/* eslint-disable no-case-declarations */
import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import sanitizeHtml from 'sanitize-html';
import { LeaseCache } from '@caching/index';
import { MailService } from '@mailer/index';
import { envVariables } from '@shared/config';
import { PropertyDAO } from '@dao/propertyDAO';
import { QueueFactory } from '@services/queue';
import { AuthCache } from '@caching/auth.cache';
import { UserCache } from '@caching/user.cache';
import { IUserBasicInfo } from '@dao/interfaces';
import { InspectionDAO } from '@dao/inspectionDAO';
import { getSystemBotUserId } from '@utils/systemBot';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { ICurrentUser } from '@interfaces/user.interface';
import { EventTypes } from '@interfaces/events.interface';
import { FacilityLedgerDAO } from '@dao/facilityLedgerDAO';
import { LEASING_CHECK_SELECT } from '@utils/propertyLeasing';
import { isPaystackReference } from '@utils/paystackReference';
import { MaintenanceRequestDAO } from '@dao/maintenanceRequestDAO';
import { InspectionStatus } from '@interfaces/inspection.interface';
import { PropertyUnitStatusEnum } from '@interfaces/propertyUnit.interface';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { PropertyTypeManager } from '@services/property/PropertyTypeManager';
import { IPropertyDocument, SMSMessageType, ICronJob } from '@interfaces/index';
import { ROLE_GROUPS, IUserRole, ROLES } from '@shared/constants/roles.constants';
import { SubscriptionService } from '@services/subscription/subscription.service';
import { MaintenanceRequestStatus } from '@interfaces/maintenanceRequest.interface';
import { DEFAULT_LATE_FEE_GRACE_DAYS, FinancialCalculator } from '@utils/financial';
import { getUidsByUserId, getUserIdsByUid } from '@services/property/propertyHelpers';
import { ProcessedWebhookData } from '@services/external/esignature/boldSign.service';
import { PaymentRecordStatus, PaymentRecordType } from '@interfaces/payments.interface';
import { PaymentGatewayService } from '@services/paymentGateway/paymentGateway.service';
import { MediaUploadService, UserService, SMSService, S3Service } from '@services/index';
import {
  EventEmitterService,
  NotificationService,
  InvitationService,
  BoldSignService,
} from '@services/index';
import {
  NotificationPriorityEnum,
  NotificationTypeEnum,
  RecipientTypeEnum,
} from '@interfaces/notification.interface';
import {
  PaymentProcessorDAO,
  InvitationDAO,
  ProfileDAO,
  PaymentDAO,
  ClientDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';
import {
  ValidationRequestError,
  InvalidRequestError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '@shared/customErrors';
import {
  ListResultWithPagination,
  IPromiseReturnedData,
  ISuccessReturnData,
  ExtractedMediaFile,
  IRequestContext,
  ResourceContext,
  UploadResult,
  MailType,
} from '@interfaces/utils.interface';
import {
  LIFECYCLE_MANAGED_LEASE_FIELDS,
  PROPERTY_APPROVAL_ROLES,
  IMMUTABLE_LEASE_FIELDS,
  convertUserRoleToEnum,
  preventTenantConflict,
  PROPERTY_STAFF_ROLES,
  LEASE_CONSTANTS,
  calcDaysElapsed,
  iterateInPages,
  createLogger,
  MoneyUtils,
  JOB_NAME,
} from '@utils/index';
import {
  ILeaseRenewalRequestData,
  ILeaseTerminationData,
  ILeaseActivationData,
  ILeaseFilterOptions,
  ILeaseRenewalData,
  ILeaseRequestData,
  ILeaseDocument,
  ILeaseFormData,
  ILeaseListItem,
  IInternalNote,
  SigningMethod,
  LeaseStatus,
  ILeaseFees,
} from '@interfaces/lease.interface';

import { LeasePdfService } from './leasePdf.service';
import { LeaseRenewalService } from './leaseRenewal.service';
import { LeaseTemplateService } from './leaseTemplateService';
import { LeaseDocumentService } from './leaseDocument.service';
import { LeaseSignatureService } from './leaseSignature.service';
import { assertESignatureEntitlement, assertOnlinePaymentsReady } from './leaseEntitlements';
import {
  assertLeaseMeetsJurisdictionRules,
  enforceLeaseApprovalRequirement,
  validateLeaseReadyForActivation,
  generatePendingChangesPreview,
  handlePendingSignatureUpdate,
  calculateFinancialSummary,
  assertAnnualRentAvailable,
  getLeaseJurisdictionTerms,
  buildSignedLeaseFilename,
  validateLeaseTermination,
  handleClosedStatusUpdate,
  calculateRenewalMetadata,
  getLeasePropertyCurrency,
  DELETABLE_LEASE_STATUSES,
  applyRentFrequencyRules,
  validateAnnualLeaseTerm,
  rejectRestrictedFields,
  assertPropertyLeasable,
  getLeaseMarketAddress,
  buildManualSignatures,
  constructActivityFeed,
  filterDocumentsByRole,
  switchesToAnnualRent,
  resolveLeaseCurrency,
  handleActiveUpdate,
  buildLeaseTimeline,
  getUserPermissions,
  buildLandlordInfo,
  filterLeaseByRole,
  handleDraftUpdate,
  validateUserRole,
  fetchLeaseByLuid,
  queueLeasePdf,
} from './leaseHelpers';

const LEASE_MANAGER_NOT_EMPLOYEE_MESSAGE =
  'Lease manager must be an active employee of this account';
const LEASE_RENEWAL_REFS_MISMATCH_MESSAGE =
  'A renewal keeps the property, unit and tenant of the lease being renewed';

interface IConstructor {
  paymentGatewayService?: PaymentGatewayService;
  maintenanceRequestDAO: MaintenanceRequestDAO;
  leaseSignatureService: LeaseSignatureService;
  leaseDocumentService: LeaseDocumentService;
  leaseTemplateService: LeaseTemplateService;
  subscriptionService: SubscriptionService;
  leaseRenewalService: LeaseRenewalService;
  notificationService: NotificationService;
  paymentProcessorDAO: PaymentProcessorDAO;
  mediaUploadService: MediaUploadService;
  facilityLedgerDAO: FacilityLedgerDAO;
  invitationService: InvitationService;
  emitterService: EventEmitterService;
  leasePdfService: LeasePdfService;
  boldSignService: BoldSignService;
  propertyUnitDAO: PropertyUnitDAO;
  inspectionDAO: InspectionDAO;
  invitationDAO: InvitationDAO;
  mailerService: MailService;
  queueFactory: QueueFactory;
  propertyDAO: PropertyDAO;
  userService: UserService;
  smsService: SMSService;
  leaseCache: LeaseCache;
  profileDAO: ProfileDAO;
  paymentDAO: PaymentDAO;
  authCache?: AuthCache;
  userCache: UserCache;
  clientDAO: ClientDAO;
  s3Service: S3Service;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

export class LeaseService {
  private readonly log: Logger;
  private readonly subscriptionService: SubscriptionService;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly userDAO: UserDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly clientDAO: ClientDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly leaseCache: LeaseCache;
  private readonly propertyDAO: PropertyDAO;
  private readonly userService: UserService;
  private readonly mailerService: MailService;
  private readonly queueFactory: QueueFactory;
  private readonly invitationDAO: InvitationDAO;
  private readonly boldSignService: BoldSignService;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly emitterService: EventEmitterService;
  private readonly invitationService: InvitationService;
  private readonly mediaUploadService: MediaUploadService;
  private readonly notificationService: NotificationService;
  private readonly leaseTemplateService: LeaseTemplateService;
  private readonly leaseRenewalService: LeaseRenewalService;
  private readonly leaseDocumentService: LeaseDocumentService;
  private readonly leaseSignatureService: LeaseSignatureService;
  private readonly leasePdfService: LeasePdfService;
  private readonly smsService: SMSService;
  private readonly paymentDAO: PaymentDAO;
  private readonly inspectionDAO: InspectionDAO;
  private readonly facilityLedgerDAO: FacilityLedgerDAO;
  private readonly maintenanceRequestDAO: MaintenanceRequestDAO;
  private readonly paymentGatewayService?: PaymentGatewayService;
  private readonly userCache: UserCache;
  private readonly authCache?: AuthCache;
  private readonly s3Service: S3Service;

  constructor({
    boldSignService,
    facilityLedgerDAO,
    inspectionDAO,
    maintenanceRequestDAO,
    clientDAO,
    emitterService,
    invitationDAO,
    invitationService,
    leaseCache,
    leaseDAO,
    leaseDocumentService,
    leasePdfService,
    leaseRenewalService,
    leaseSignatureService,
    leaseTemplateService,
    mailerService,
    mediaUploadService,
    notificationService,
    profileDAO,
    propertyDAO,
    propertyUnitDAO,
    queueFactory,
    smsService,
    paymentDAO,
    paymentProcessorDAO,
    paymentGatewayService,
    userCache,
    authCache,
    userDAO,
    userService,
    s3Service,
    subscriptionService,
  }: IConstructor) {
    this.subscriptionService = subscriptionService;
    this.userDAO = userDAO;
    this.leaseDAO = leaseDAO;
    this.clientDAO = clientDAO;
    this.profileDAO = profileDAO;
    this.leaseCache = leaseCache;
    this.propertyDAO = propertyDAO;
    this.userService = userService;
    this.queueFactory = queueFactory;
    this.mailerService = mailerService;
    this.invitationDAO = invitationDAO;
    this.emitterService = emitterService;
    this.propertyUnitDAO = propertyUnitDAO;
    this.boldSignService = boldSignService;
    this.log = createLogger('LeaseService');
    this.invitationService = invitationService;
    this.mediaUploadService = mediaUploadService;
    this.notificationService = notificationService;
    this.leaseTemplateService = leaseTemplateService;
    this.leaseDocumentService = leaseDocumentService;
    this.leasePdfService = leasePdfService;
    this.leaseRenewalService = leaseRenewalService;
    this.leaseSignatureService = leaseSignatureService;
    this.smsService = smsService;
    this.paymentDAO = paymentDAO;
    this.inspectionDAO = inspectionDAO;
    this.facilityLedgerDAO = facilityLedgerDAO;
    this.maintenanceRequestDAO = maintenanceRequestDAO;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.paymentGatewayService = paymentGatewayService;
    this.userCache = userCache;
    this.authCache = authCache;
    this.s3Service = s3Service;
  }

  async createLease(
    cuid: string,
    data: ILeaseRequestData,
    ctx: IRequestContext,
    newFiles?: ExtractedMediaFile[]
  ): IPromiseReturnedData<ILeaseDocument> {
    const currentuser = ctx.currentuser!;

    if (!cuid) {
      throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error(`Client with cuid ${cuid} not found`);
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    if (data.signingMethod === SigningMethod.ELECTRONIC) {
      await assertESignatureEntitlement(this.subscriptionService, cuid);
    }

    if (data.fees?.acceptedPaymentMethod === 'auto-debit') {
      await assertOnlinePaymentsReady(this.paymentProcessorDAO, cuid);
    }

    // Unapproved properties are found too, so assertPropertyLeasable can say why they're blocked
    const property = await this.propertyDAO.findFirst(
      { pid: data.property.pid, cuid, deletedAt: null },
      { select: LEASING_CHECK_SELECT }
    );

    if (!property) {
      this.log.error(`Property ${data.property.pid} not found for client ${cuid}`);
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    if (
      property.operationalStatus === 'maintenance' ||
      property.operationalStatus === 'construction'
    ) {
      throw new BadRequestError({ message: t('lease.errors.propertyUnderMaintenance') });
    }

    // Approved, management authorized and ownership verified — imported properties included
    assertPropertyLeasable(property);

    const { hasErrors, errors, tenantInfo, propertyInfo, unitId, managedById } =
      await this.validateLeaseData(cuid, data, property);
    if (hasErrors) {
      throw new ValidationRequestError({
        message: t('lease.errors.validationFailed') || 'Lease validation failed',
        errorInfo: errors,
      });
    }

    // Before any upload, so a rejected annual setup leaves no files behind
    const leaseFees = MoneyUtils.parseLeaseFees(data.fees);
    applyRentFrequencyRules(leaseFees);
    assertAnnualRentAvailable(leaseFees.paymentFrequency, property.address);
    assertLeaseMeetsJurisdictionRules(property.address, {
      ...leaseFees,
      templateType: data.templateType || 'residential-single-family',
      petDeposit: MoneyUtils.parsePetPolicyFees(data.petPolicy)?.deposit,
    });
    validateAnnualLeaseTerm({
      paymentFrequency: leaseFees.paymentFrequency,
      type: data.type,
      startDate: data.duration?.startDate,
      endDate: data.duration?.endDate,
    });
    // The property's currency, or USD for an offline lease on a Nigerian property
    leaseFees.currency = resolveLeaseCurrency(
      (property.fees as any)?.currency ?? 'USD',
      data.fees?.currency,
      leaseFees.acceptedPaymentMethod
    );

    if (!tenantInfo || !tenantInfo.tenantId) {
      throw new BadRequestError({
        message:
          'Tenant information is required. Please provide either a valid tenant ID or email address with an existing invitation.',
      });
    }

    data.fees.currency = leaseFees.currency;

    // Prevent conflict of interest: user cannot create lease for themselves as tenant
    const tenantIdStr =
      typeof tenantInfo.tenantId === 'object'
        ? tenantInfo.tenantId.toString()
        : tenantInfo.tenantId;

    if (tenantIdStr === currentuser.sub && !tenantInfo.useInvitationIdAsTenantId) {
      throw new ForbiddenError({
        message: t('lease.errors.cannotCreateOwnLease'),
      });
    }

    if (
      data.tenantInfo.email &&
      data.tenantInfo.firstName &&
      data.tenantInfo.lastName &&
      !data.tenantInfo.uid &&
      tenantInfo.useInvitationIdAsTenantId
    ) {
      try {
        const invitationResult = await this.invitationService.sendInvitation(
          currentuser.sub,
          cuid,
          {
            inviteeEmail: data.tenantInfo.email,
            personalInfo: {
              firstName: data.tenantInfo.firstName,
              lastName: data.tenantInfo.lastName,
            },
            role: IUserRole.TENANT,
            status: 'pending',
          }
        );

        if (invitationResult.success && invitationResult.data.invitation) {
          tenantInfo.tenantId = invitationResult.data.invitation._id;
        } else {
          throw new Error('Failed to create invitation: No invitation returned');
        }
      } catch (invitationError) {
        this.log.error('Failed to create tenant invitation', {
          error: invitationError instanceof Error ? invitationError.message : 'Unknown error',
          email: data.tenantInfo.email,
        });

        throw new BadRequestError({
          message: `Failed to create tenant invitation: ${invitationError instanceof Error ? invitationError.message : 'Unknown error'}`,
        });
      }
    }

    const userRoleEnum = convertUserRoleToEnum(currentuser.client.role);
    if (
      !PROPERTY_STAFF_ROLES.includes(userRoleEnum) &&
      !PROPERTY_APPROVAL_ROLES.includes(userRoleEnum)
    ) {
      throw new InvalidRequestError({ message: 'You are not authorized to create leases.' });
    }

    let approvalStatus: 'approved' | 'pending' = 'pending';
    let message = 'Lease submitted for approval';
    const approvalDetails: any[] = [];

    if (PROPERTY_APPROVAL_ROLES.includes(userRoleEnum)) {
      approvalStatus = 'approved';
      approvalDetails.push({
        action: 'created',
        actor: currentuser.sub,
        timestamp: new Date(),
        notes: 'Auto-approved by admin/manager',
      });
      message = 'Lease created and approved successfully';
    } else if (PROPERTY_STAFF_ROLES.includes(userRoleEnum)) {
      approvalStatus = 'pending';
      approvalDetails.push({
        action: 'created',
        actor: currentuser.sub,
        timestamp: new Date(),
      });
    }
    const landlordInfo = await buildLandlordInfo(
      cuid,
      property._id.toString(),
      {
        clientDAO: this.clientDAO,
        propertyDAO: this.propertyDAO,
        profileDAO: this.profileDAO,
      },
      { requireManagementAuth: true }
    );

    const isMultiUnit = PropertyTypeManager.supportsMultipleUnits(property.propertyType);
    const hasUnitNumber = !!unitId;
    const ownershipType = property.owner?.type || 'company_owned';

    // If external_owner/self_owned AND has unit number, the landlord owns just the unit
    const hasUnitOwner =
      hasUnitNumber && (ownershipType === 'external_owner' || ownershipType === 'self_owned');

    const internalNotes = data.internalNotes?.length
      ? await this.resolveInternalNoteAuthors(data.internalNotes, currentuser)
      : undefined;

    // Uploaded after every check and saved with the lease in the same write. The id is chosen
    // here so the S3 keys carry it, as they do for documents added to the lease later. A new
    // lease is unsigned, so each file is stored as its agreement.
    const leaseId = new Types.ObjectId();
    const uploads = newFiles?.length
      ? await this.mediaUploadService.uploadRequestFiles(
          { scannedFiles: newFiles },
          {
            resourceName: 'lease',
            resourceId: leaseId.toString(),
            fieldName: 'leaseDocument',
            actorId: currentuser.sub,
          }
        )
      : [];
    const leaseDocuments = uploads.length
      ? this.leaseDAO.buildLeaseDocumentEntries(uploads, currentuser.sub)
      : [];

    // tenantInfo and property carry public ids; the lease stores the resolved refs set below
    const { tenantInfo: _requestedTenant, property: _requestedProperty, ...leaseFields } = data;
    let result: { lease: ILeaseDocument };
    try {
      const session = await this.leaseDAO.startSession();
      result = await this.leaseDAO.withTransaction(session, async (session) => {
        const parsedLeaseData = {
          ...leaseFields,
          _id: leaseId,
          ...(leaseDocuments.length && { leaseDocuments }),
          cuid,
          tenantId: tenantInfo.tenantId,
          createdBy: currentuser.sub,
          signingMethod: data.signingMethod || SigningMethod.PENDING,
          templateType: data.templateType || 'residential-single-family',
          landlordName: landlordInfo.landlordName,
          fees: leaseFees,
          ...(data.petPolicy && { petPolicy: MoneyUtils.parsePetPolicyFees(data.petPolicy) }),
          internalNotes,
          legalTerms: data.legalTerms
            ? {
                text: data.legalTerms.text ? sanitizeHtml(data.legalTerms.text) : undefined,
                html: data.legalTerms.html ? sanitizeHtml(data.legalTerms.html) : undefined,
                url: data.legalTerms.url,
              }
            : undefined,
          // Stored refs are ObjectIds resolved from the request's public ids
          property: {
            id: property._id,
            address: propertyInfo?.address || 'REQUIRED',
            unitId,
            ...(managedById && { managedBy: managedById }),
            propertyType: propertyInfo?.propertyType,
            name: propertyInfo?.name,
            unitNumber: propertyInfo?.unitNumber,
            specifications: propertyInfo?.specifications,
          },
          approvalStatus,
          approvalDetails,
          ...(approvalStatus === 'approved' && { status: LeaseStatus.READY_FOR_SIGNATURE }),
          useInvitationIdAsTenantId: tenantInfo.useInvitationIdAsTenantId,
          metadata: {
            ...landlordInfo,
            hasUnitOwner,
            isMultiUnit,
            ownershipType,
            propertyName: property.name,
            propertyType: property.propertyType,
            ...(tenantInfo.pendingTenantEmail && {
              pendingTenantEmail: tenantInfo.pendingTenantEmail,
            }),
          },
        };

        const lease = await this.leaseDAO.createLease(cuid, parsedLeaseData, session);

        if (tenantInfo.useInvitationIdAsTenantId) {
          this.log.warn('Lease created with invitation as temporary tenant', {
            leaseId: lease.luid,
            invitationId: tenantInfo.tenantId.toString(),
          });
        }

        // Reserve the unit so no second lease can be created for it while this draft exists
        if (unitId) {
          await this.propertyUnitDAO.updateById(
            unitId.toString(),
            { status: PropertyUnitStatusEnum.RESERVED },
            session
          );
        }

        return { lease };
      });
    } catch (error) {
      await this.removeUploadsAfterFailedWrite(uploads, leaseId.toString());
      throw error;
    }

    if (approvalStatus === 'pending') {
      try {
        await this.notificationService.handlePropertyUpdateNotifications({
          userRole: currentuser.client.role,
          updatedProperty: result.lease as any,
          propertyName: `Lease ${result.lease.leaseNumber}`,
          actorUserId: currentuser.sub,
          actorDisplayName: currentuser.displayName,
          cuid,
          updateData: data,
          resource: {
            resourceType: ResourceContext.LEASE,
            resourceId: result.lease._id.toString(),
            resourceUid: result.lease.luid,
          },
        });
      } catch (notificationError) {
        this.log.error('Failed to send lease approval notification', {
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
          leaseId: result.lease.luid,
        });
      }
    }

    this.log.info(`Lease created successfully: ${result.lease.luid}`, {
      approvalStatus,
    });

    await this.leaseCache.invalidateLeaseLists(cuid);

    return { success: true, data: await this.withSignedDocuments(result.lease), message };
  }

  /**
   * Uploads the files sent with a lease edit and attaches them in the same request, once the
   * edit itself is saved (edits are written by several status-specific paths). If attaching
   * fails the files are removed from S3 again. Returns null when no files were sent.
   */
  async addUploadedDocuments(
    cuid: string,
    luid: string,
    files: ExtractedMediaFile[] | undefined,
    actorId: string
  ): Promise<ILeaseDocument | null> {
    if (!files?.length) return null;

    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    const leaseId = lease._id.toString();
    const uploads = await this.mediaUploadService.uploadRequestFiles(
      { scannedFiles: files },
      { resourceName: 'lease', resourceId: leaseId, fieldName: 'leaseDocument', actorId }
    );

    let updated: ILeaseDocument | null = null;
    try {
      // Typed against the lease as it is now: once signed, an upload is stored as 'other'
      ({ data: updated } = await this.leaseDocumentService.updateLeaseDocuments(
        leaseId,
        uploads,
        actorId
      ));
    } finally {
      if (!updated) await this.removeUploadsAfterFailedWrite(uploads, leaseId);
    }

    await this.leaseCache.invalidateLease(cuid, luid);
    await this.leaseCache.invalidateLeaseLists(cuid);
    return this.withSignedDocuments(updated!);
  }

  /**
   * The documents list the lease detail GET returns (role-filtered), for a lease that a write
   * returned already signed — so a write response can carry the same list.
   */
  documentsForViewer(lease: ILeaseDocument, currentuser: ICurrentUser): any[] {
    return filterDocumentsByRole(
      lease.leaseDocuments ?? [],
      convertUserRoleToEnum(currentuser.client.role)
    );
  }

  /** The write that would have referenced these files failed, so nothing points at them. */
  private async removeUploadsAfterFailedWrite(uploads: UploadResult[], leaseId: string) {
    if (!uploads.length) return;
    try {
      await this.mediaUploadService.removeUploadedFiles(uploads);
    } catch (error) {
      this.log.error(
        { error, leaseId },
        'Failed to remove files uploaded for a failed lease write'
      );
    }
  }

  /** Signs document URLs on a written lease like a read does, so new files open at once. */
  private async withSignedDocuments(lease: ILeaseDocument): Promise<ILeaseDocument> {
    const plain = (lease.toObject ? lease.toObject() : lease) as ILeaseDocument;
    if (plain.leaseDocuments?.length) {
      await this.s3Service.signFileUrls(plain.leaseDocuments as any[]);
    }
    return plain;
  }

  async getFilteredLeases(
    cuid: string,
    filters: ILeaseFilterOptions,
    options: any,
    context?: IRequestContext
  ): ListResultWithPagination<ILeaseListItem[]> {
    const TENANT_VISIBLE_STATUSES: LeaseStatus[] = [
      LeaseStatus.ACTIVE,
      LeaseStatus.EXPIRED,
      LeaseStatus.TERMINATED,
    ];

    if (context?.currentuser?.client?.role === 'tenant') {
      const requested = filters.status;
      const arr = requested ? (Array.isArray(requested) ? requested : [requested]) : [];
      const safe = arr.filter((s) => TENANT_VISIBLE_STATUSES.includes(s));
      filters = {
        ...filters,
        status: safe.length ? safe : TENANT_VISIBLE_STATUSES,
        tenantId: context.currentuser.sub, // always scope to caller — never trust client-supplied tenantId
      };
    }

    // Resolve public puid → internal ObjectId so the DAO can filter by property.unitId
    if (filters.unitPuid) {
      const unit = await this.propertyUnitDAO.findFirst({
        puid: filters.unitPuid,
        cuid,
        deletedAt: null,
      });
      if (unit) {
        filters = { ...filters, unitId: unit._id };
      }
      delete (filters as any).unitPuid;
    }

    this.log.info(`Getting filtered leases for client ${cuid}`, { filters });

    try {
      const cachedResult = await this.leaseCache.getClientLeases(cuid, options, filters as any);

      if (cachedResult.success && cachedResult.data) {
        this.log.info('Returning leases from cache', {
          cuid,
          count: cachedResult.data.leases?.length || 0,
        });

        return {
          items: cachedResult.data.leases,
          pagination: {
            currentPage: options.page || 1,
            perPage: options.limit || 10,
            total: cachedResult.data.pagination.total,
            totalPages: Math.ceil(cachedResult.data.pagination.total / (options.limit || 10)),
            hasMoreResource:
              (options.page || 1) <
              Math.ceil(cachedResult.data.pagination.total / (options.limit || 10)),
          },
        };
      }
      const result = await this.leaseDAO.getFilteredLeases(cuid, filters, options);

      await this.leaseCache.saveClientLeases(cuid, result.items, {
        pagination: options,
        filter: filters as any,
        totalCount: result.pagination?.total,
      });

      return {
        items: result.items,
        pagination: result.pagination,
      };
    } catch (error) {
      this.log.error('Error getting filtered leases:', error);
      throw error;
    }
  }

  async getLeaseById(
    cxt: IRequestContext,
    luid: string,
    includeFormattedData: boolean = true
  ): Promise<ISuccessReturnData<any>> {
    try {
      const { cuid } = cxt.request.params;

      if (!cuid || !luid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const lease = await this.leaseDAO.findFirst(
        { luid },
        includeFormattedData
          ? {
              populate: ['tenantInfo', 'propertyInfo', 'propertyUnitInfo'],
            }
          : undefined
      );

      if (!lease) {
        throw new InvalidRequestError({
          message: t('common.errors.notFound', { resource: 'Lease' }),
        });
      }

      if (lease.cuid !== cuid) {
        throw new InvalidRequestError({ message: t('common.errors.insufficientPermissions') });
      }

      const userRole = convertUserRoleToEnum(cxt.currentuser!.client.role);

      // Checked before either response shape — a tenant only ever reads their own lease
      if (userRole === IUserRole.TENANT) {
        const tenantIdStr =
          typeof lease.tenantId === 'object' && lease.tenantId !== null
            ? (lease.tenantId as any)._id?.toString()
            : lease.tenantId?.toString();

        if (tenantIdStr !== cxt.currentuser!.sub) {
          throw new InvalidRequestError({ message: t('common.errors.insufficientPermissions') });
        }
      }

      if (!includeFormattedData) {
        return {
          success: true,
          message: t('common.success.retrieved', { resource: 'Lease' }),
          data: { lease: await this.withLeasePublicIds(lease) },
        };
      }

      const filteredLease = filterLeaseByRole(lease, cxt.currentuser!.sub, userRole);
      const createdBy = await this.profileDAO.findFirst(
        { user: lease.createdBy },
        {
          select:
            'personalInfo.firstName personalInfo.lastName personalInfo.phoneNumber personalInfo.avatar',
        }
      );
      // The bucket is private: send short-lived signed avatar links
      const avatars = [
        createdBy?.personalInfo?.avatar,
        (lease.tenantInfo as any)?.personalInfo?.avatar,
      ].filter((avatar): avatar is { url: string; key: string } => !!avatar?.key);
      await this.s3Service.signFileUrls(avatars);

      const response: any = {
        lease: {
          ...filteredLease,
          daysUntilExpiry: lease.daysUntilExpiry,
          isExpiringSoon: lease.isExpiringSoon,
          isInGracePeriod: lease.isInGracePeriod,
          expiryGracePeriodDays: lease.expiryGracePeriodDays,
          expiryGracePeriodDaysRemaining: lease.expiryGracePeriodDaysRemaining,
          createdBy,
          tenant: {
            id: lease.tenantId,
            fullname: lease.tenantInfo?.fullname,
            email: (lease.tenantInfo as any)?.user?.email,
            phone: (lease.tenantInfo as any)?.personalInfo?.phoneNumber,
            avatar: (lease.tenantInfo as any)?.personalInfo?.avatar,
          },
        },
        property: lease.propertyInfo || lease.property,
        unit: {
          unitId: lease.propertyUnitInfo?._id,
          unitNumber: lease.propertyUnitInfo?.unitNumber,
          status: lease.propertyUnitInfo?.status,
          floor: lease.propertyUnitInfo?.floor,
          specifications: lease.propertyUnitInfo?.specifications,
        },
      };

      const { items: leasePayments } = await this.paymentDAO.findByLease(
        lease._id.toString(),
        cuid
      );
      response.payments = leasePayments || [];
      response.documents = filterDocumentsByRole(lease.leaseDocuments || [], userRole);
      if (response.documents?.length) {
        await this.s3Service.signFileUrls(response.documents as any[]);
      }
      // The feed names staff and shows approval and rejection notes, so tenants don't get it
      response.activity = userRole === IUserRole.TENANT ? [] : constructActivityFeed(lease);
      response.timeline = buildLeaseTimeline(lease);
      response.permissions = getUserPermissions(lease, cxt.currentuser!, {
        isUnderUserControl: await this.isLeaseUnderUserControl(lease, cxt.currentuser!),
      });
      response.financialSummary = calculateFinancialSummary(lease, leasePayments || []);

      const pendingChangesPreview = generatePendingChangesPreview(lease, cxt.currentuser!);
      if (pendingChangesPreview) {
        response.pendingChangesPreview = pendingChangesPreview;
      }

      // Only calculate renewal metadata for active leases
      // draft_renewal leases ARE the renewal, so calculating renewal metadata would be wrong
      if (lease.status === 'active') {
        const renewalMetadata = calculateRenewalMetadata(lease);
        if (renewalMetadata) {
          response.renewalMetadata = renewalMetadata;
        }
      }

      return {
        success: true,
        message: t('common.success.retrieved', { resource: 'Lease' }),
        data: response,
      };
    } catch (error: any) {
      this.log.error('Error getting lease by ID:', error);
      throw error;
    }
  }

  async updateLease(
    cxt: IRequestContext,
    luid: string,
    updateData: Partial<ILeaseRequestData>
  ): Promise<ISuccessReturnData<any>> {
    try {
      const { cuid } = cxt.request.params;
      const currentUser = cxt.currentuser!;

      const userRole = convertUserRoleToEnum(currentUser.client.role);
      if (!PROPERTY_STAFF_ROLES.includes(userRole) && !PROPERTY_APPROVAL_ROLES.includes(userRole)) {
        throw new ForbiddenError({ message: 'You are not authorized to update leases.' });
      }

      // Status/approval/signature changes must go through the lifecycle endpoints so their
      // checks and side effects (invoicing, events, notifications) can't be bypassed
      rejectRestrictedFields(
        updateData,
        LIFECYCLE_MANAGED_LEASE_FIELDS,
        'lease.errors.lifecycleManagedFields'
      );

      const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
      if (!lease) {
        throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
      }

      // Only switching TO electronic needs the plan feature — leases that are
      // already electronic stay editable after a plan downgrade.
      if (
        updateData.signingMethod === SigningMethod.ELECTRONIC &&
        lease.signingMethod !== SigningMethod.ELECTRONIC
      ) {
        await assertESignatureEntitlement(this.subscriptionService, cuid);
      }

      // Only switching TO auto-debit needs a finished payment account, as with e-signature above
      if (
        updateData.fees?.acceptedPaymentMethod === 'auto-debit' &&
        lease.fees?.acceptedPaymentMethod !== 'auto-debit'
      ) {
        await assertOnlinePaymentsReady(this.paymentProcessorDAO, cuid);
      }

      // Prevent conflict of interest: cannot update a lease where you are the tenant
      preventTenantConflict(
        currentUser.sub,
        lease.tenantId as any,
        t('lease.errors.cannotUpdateOwnLease')
      );

      if (
        lease.status === LeaseStatus.PENDING_SIGNATURE &&
        !PROPERTY_APPROVAL_ROLES.includes(userRole)
      ) {
        throw new ValidationRequestError({
          message:
            'Cannot edit lease while pending signature. Only administrators can modify pending signature leases.',
        });
      }

      const { property: requestedProperty, ...otherUpdates } = updateData;
      const cleanUpdateData: Partial<ILeaseFormData> = {
        ...otherUpdates,
      } as Partial<ILeaseFormData>;
      if (requestedProperty) {
        cleanUpdateData.property = (await this.resolveLeasePropertyUpdate(
          cuid,
          lease,
          requestedProperty
        )) as ILeaseFormData['property'];
      }
      const isApprovalRole = PROPERTY_APPROVAL_ROLES.includes(userRole);
      // The property's address is looked up once, only for edits to the money terms
      const marketAddress =
        cleanUpdateData.fees || cleanUpdateData.petPolicy
          ? await getLeaseMarketAddress(this.propertyDAO, lease)
          : null;

      if (cleanUpdateData.fees) {
        cleanUpdateData.fees = MoneyUtils.parseMoneyInput(cleanUpdateData.fees);
        applyRentFrequencyRules(cleanUpdateData.fees!, { fees: lease.fees, status: lease.status });
        const requestedFrequency = (cleanUpdateData.fees as Partial<ILeaseFees>).paymentFrequency;
        if (switchesToAnnualRent(requestedFrequency, lease.fees?.paymentFrequency)) {
          assertAnnualRentAvailable(
            requestedFrequency,
            marketAddress,
            lease.fees?.paymentFrequency
          );
        }
      }
      // Only when the edit touches the term, so older yearly leases stay editable otherwise
      if (cleanUpdateData.fees || cleanUpdateData.type || cleanUpdateData.duration) {
        validateAnnualLeaseTerm({
          paymentFrequency:
            (cleanUpdateData.fees as Partial<ILeaseFees> | undefined)?.paymentFrequency ??
            lease.fees?.paymentFrequency,
          type: cleanUpdateData.type ?? lease.type,
          startDate: cleanUpdateData.duration?.startDate ?? lease.duration?.startDate,
          endDate: cleanUpdateData.duration?.endDate ?? lease.duration?.endDate,
        });
      }
      if (cleanUpdateData.fees) {
        // Same currency rule as createLease; skipped when the lease has no property reference
        // (test fixtures / legacy data)
        const propertyCurrency = await getLeasePropertyCurrency(this.propertyDAO, lease);
        if (propertyCurrency) {
          const fees = cleanUpdateData.fees as Partial<ILeaseFees>;
          // An active lease keeps the currency its charges are billed in
          const requestedCurrency =
            lease.status === LeaseStatus.ACTIVE
              ? lease.fees?.currency
              : (fees.currency ?? lease.fees?.currency);
          fees.currency = resolveLeaseCurrency(
            propertyCurrency,
            requestedCurrency,
            fees.acceptedPaymentMethod ?? lease.fees?.acceptedPaymentMethod
          );
        }
      }

      // Converted before routing so staff edits staged in pendingChanges are stored in cents too
      if (cleanUpdateData.petPolicy) {
        cleanUpdateData.petPolicy = MoneyUtils.parsePetPolicyFees(cleanUpdateData.petPolicy);
      }

      if (cleanUpdateData.fees || cleanUpdateData.petPolicy) {
        const fees = (cleanUpdateData.fees ?? {}) as Partial<ILeaseFees>;
        assertLeaseMeetsJurisdictionRules(marketAddress, {
          templateType: cleanUpdateData.templateType ?? lease.templateType,
          rentAmount: fees.rentAmount ?? lease.fees?.rentAmount,
          securityDeposit: fees.securityDeposit ?? lease.fees?.securityDeposit,
          lateFeeType: fees.lateFeeType ?? lease.fees?.lateFeeType,
          lateFeeAmount: fees.lateFeeAmount ?? lease.fees?.lateFeeAmount,
          lateFeePercentage: fees.lateFeePercentage ?? lease.fees?.lateFeePercentage,
          petDeposit: cleanUpdateData.petPolicy?.deposit ?? lease.petPolicy?.deposit,
          currency: fees.currency ?? lease.fees?.currency,
        });
      }

      // Sanitize legalTerms HTML/text content
      if (cleanUpdateData.legalTerms) {
        cleanUpdateData.legalTerms = {
          text: cleanUpdateData.legalTerms.text
            ? sanitizeHtml(cleanUpdateData.legalTerms.text)
            : undefined,
          html: cleanUpdateData.legalTerms.html
            ? sanitizeHtml(cleanUpdateData.legalTerms.html)
            : undefined,
          url: cleanUpdateData.legalTerms.url,
        };
      }

      if (Array.isArray(cleanUpdateData.internalNotes)) {
        cleanUpdateData.internalNotes = await this.resolveInternalNoteAuthors(
          cleanUpdateData.internalNotes,
          currentUser,
          lease.internalNotes
        );
      }

      rejectRestrictedFields(
        cleanUpdateData,
        IMMUTABLE_LEASE_FIELDS,
        'lease.errors.immutableFields'
      );
      let result = null;
      switch (lease.status) {
        case LeaseStatus.READY_FOR_SIGNATURE:
        case LeaseStatus.PENDING_SIGNATURE:
          result = await handlePendingSignatureUpdate(
            cxt,
            lease,
            cleanUpdateData,
            currentUser,
            isApprovalRole,
            this.leaseDAO,
            this.leaseCache
          );
          break;
        case LeaseStatus.TERMINATED:
        case LeaseStatus.CANCELLED:
        case LeaseStatus.EXPIRED:
          result = await handleClosedStatusUpdate(
            cxt,
            lease,
            cleanUpdateData,
            currentUser,
            isApprovalRole,
            this.leaseDAO,
            this.leaseCache
          );
          break;
        case LeaseStatus.ACTIVE:
          result = await handleActiveUpdate(
            cxt,
            lease,
            cleanUpdateData,
            currentUser,
            isApprovalRole,
            this.leaseDAO,
            this.profileDAO,
            this.leaseCache
          );
          // Notify tenant (email + in-app) when an admin directly updates an active lease
          if (result?.success && !result.data?.requiresApproval && lease.tenantId) {
            let leaseUrl = `${envVariables.FRONTEND.URL}/login`;
            try {
              // tenantInfo is a virtual that requires population — resolve tenant email from profile/user directly
              const tenantProfile = await this.profileDAO.findFirst(
                { user: lease.tenantId, deletedAt: null },
                { populate: { path: 'user', select: 'email uid' } }
              );
              const tenantEmail = (tenantProfile as any)?.user?.email;
              // The tenant portal is routed by the tenant's uid
              const tenantUid = (tenantProfile as any)?.user?.uid;
              leaseUrl = tenantUid
                ? `${envVariables.FRONTEND.URL}/tenants/${cuid}/${tenantUid}/lease/${lease.luid}`
                : `${envVariables.FRONTEND.URL}/login`;
              const tenantName =
                tenantProfile?.personalInfo?.firstName && tenantProfile?.personalInfo?.lastName
                  ? `${tenantProfile.personalInfo.firstName} ${tenantProfile.personalInfo.lastName}`
                  : 'Tenant';

              if (tenantEmail) {
                const emailQueue = this.queueFactory.getQueue('emailQueue');
                emailQueue.addJobToQueue(JOB_NAME.LEASE_ADMIN_UPDATED_JOB, {
                  emailType: MailType.LEASE_ADMIN_UPDATED,
                  subject: 'Your Lease Has Been Updated',
                  to: tenantEmail,
                  data: {
                    tenantName,
                    leaseNumber: lease.leaseNumber,
                    propertyAddress: lease.property?.address || '',
                    updatedBy: currentUser.fullname || 'Property Manager',
                    leaseUrl,
                  },
                  client: { cuid },
                });
              }
            } catch (error) {
              this.log.error(`Failed to queue admin-update email for lease ${lease.luid}:`, error);
            }

            try {
              await this.notificationService.createNotificationFromTemplate(
                'lease.adminUpdated',
                { leaseNumber: lease.leaseNumber },
                lease.tenantId.toString(),
                NotificationTypeEnum.LEASE,
                NotificationPriorityEnum.MEDIUM,
                cuid,
                currentUser.sub,
                {
                  resourceName: ResourceContext.LEASE,
                  resourceUid: lease.luid,
                  resourceId: lease._id.toString(),
                  metadata: { leaseUrl },
                },
                true // changes to an active lease are a legal notice
              );
            } catch (error) {
              this.log.error(
                `Failed to create in-app notification for lease ${lease.luid}:`,
                error
              );
            }

            // SMS notification to tenant
            this.smsService
              .sendToUser(
                cuid,
                lease.tenantId.toString(),
                `Your lease ${lease.leaseNumber} has been updated by your property manager.`,
                SMSMessageType.LEASE_REMINDER
              )
              .catch((err: any) => {
                this.log.warn({ err }, 'SMS send failed (fire-and-forget)');
              });
          }
          break;
        case LeaseStatus.DRAFT:
          result = await handleDraftUpdate(
            cxt,
            lease,
            cleanUpdateData,
            currentUser,
            this.leaseDAO,
            this.profileDAO,
            this.leaseCache
          );
          break;
        default:
          throw new ValidationRequestError({
            message: `Cannot update lease with status: ${lease.status}`,
          });
      }

      return result
        ? result
        : { success: false, message: 'No updates were made to the lease.', data: null };
    } catch (error: any) {
      this.log.error('Error updating lease:', error);
      throw error;
    }
  }

  /**
   * The raw lease plus the public ids of its property (pid), unit (puid), manager, tenant and
   * note authors (user uids), so the edit form can preselect them and send them back without
   * ObjectIds.
   */
  private async withLeasePublicIds(lease: ILeaseDocument) {
    const leaseObj = lease.toObject();
    const noteAuthorIds = (lease.internalNotes ?? []).map((note) => note.authorId);
    const [property, unit, uidsByUserId] = await Promise.all([
      this.propertyDAO.findFirst({ _id: lease.property.id }, { projection: 'pid' }),
      lease.property.unitId
        ? this.propertyUnitDAO.findFirst({ _id: lease.property.unitId }, { projection: 'puid' })
        : null,
      getUidsByUserId(this.userDAO, [lease.property.managedBy, lease.tenantId, ...noteAuthorIds]),
    ]);

    return {
      ...leaseObj,
      ...(leaseObj.internalNotes && {
        internalNotes: leaseObj.internalNotes.map((note: IInternalNote) => ({
          ...note,
          authorId: uidsByUserId.get(String(note.authorId)) ?? null,
        })),
      }),
      property: {
        ...leaseObj.property,
        pid: property?.pid ?? null,
        puid: unit?.puid ?? null,
        managedByUid: uidsByUserId.get(String(lease.property.managedBy)) ?? null,
      },
      // null while the lease still points at a pending invitation rather than a user
      tenantUid: uidsByUserId.get(String(lease.tenantId)) ?? null,
    };
  }

  /**
   * Swaps a lease update's public property ids for the ObjectId refs stored on the lease, each
   * resolved within the client: pid → property.id, puid → property.unitId (a unit of the lease's
   * property, or of the new one when pid changes it) and the manager's uid → property.managedBy.
   */
  private async resolveLeasePropertyUpdate(
    cuid: string,
    lease: ILeaseDocument,
    requestedProperty: Partial<ILeaseRequestData['property']>
  ): Promise<Partial<ILeaseFormData['property']>> {
    const { pid, puid, managedBy, ...otherFields } = requestedProperty;
    const resolved: Partial<ILeaseFormData['property']> = { ...otherFields };

    let propertyId = lease.property.id;
    if (pid) {
      const property = await this.propertyDAO.findFirst(
        { pid, cuid, approvalStatus: 'approved', deletedAt: null },
        { projection: '_id' }
      );
      if (!property) {
        throw new BadRequestError({
          message: t('common.errors.notFound', { resource: 'Property' }),
        });
      }
      resolved.id = property._id;
      propertyId = property._id;
    }

    if (puid) {
      const unit = await this.propertyUnitDAO.findFirst({
        puid,
        propertyId,
        cuid,
        deletedAt: null,
      });
      if (!unit) {
        throw new BadRequestError({
          message: 'Unit not found or does not belong to this property',
        });
      }
      resolved.unitId = unit._id.toString();
    }

    if (managedBy) {
      const managerIds = await getUserIdsByUid(
        this.userDAO,
        cuid,
        [managedBy],
        ROLE_GROUPS.EMPLOYEE_ROLES
      );
      const managedById = managerIds.get(managedBy);
      if (!managedById) {
        throw new BadRequestError({ message: LEASE_MANAGER_NOT_EMPLOYEE_MESSAGE });
      }
      resolved.managedBy = managedById;
    }

    return resolved;
  }

  /**
   * Internal notes name their author by user uid; swaps each for the ObjectId the lease stores and
   * sanitizes the text. A note can only be attributed to the current user (a note without an
   * author is theirs) or to an author of the lease's existing notes, so edits keep authorship.
   */
  private async resolveInternalNoteAuthors(
    notes: IInternalNote[],
    currentuser: ICurrentUser,
    existingNotes: IInternalNote[] = []
  ): Promise<IInternalNote[]> {
    const authorIdsByUid = new Map<string, string>([[currentuser.uid, currentuser.sub]]);
    const existingAuthorUids = await getUidsByUserId(
      this.userDAO,
      existingNotes.map((note) => note.authorId)
    );
    for (const [userId, uid] of existingAuthorUids) authorIdsByUid.set(uid, userId);

    return notes.map((note) => {
      const authorId = authorIdsByUid.get(note.authorId ? String(note.authorId) : currentuser.uid);
      if (!authorId) {
        throw new BadRequestError({
          message: t('common.errors.notFound', { resource: 'Note author' }),
        });
      }
      return {
        ...note,
        authorId: new Types.ObjectId(authorId),
        note: sanitizeHtml(note.note ?? ''),
        html: note.html ? sanitizeHtml(note.html) : undefined,
      };
    });
  }

  /**
   * Delegate to LeaseSignatureService. Plan check lives here so it covers both
   * the signature route and the renewal auto-send cron.
   */
  async sendLeaseForSignature(cxt: IRequestContext): Promise<ISuccessReturnData> {
    await assertESignatureEntitlement(this.subscriptionService, cxt.request.params.cuid);
    return this.leaseSignatureService.sendLeaseForSignature(cxt);
  }

  async deleteLease(cuid: string, leaseId: string, userId: string): IPromiseReturnedData<boolean> {
    this.log.info(`Deleting lease ${leaseId} for client ${cuid}`);

    const lease = await this.leaseDAO.findFirst({
      luid: leaseId,
      cuid,
      deletedAt: null,
    });

    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    preventTenantConflict(userId, lease.tenantId as any);

    if (!DELETABLE_LEASE_STATUSES.includes(lease.status as LeaseStatus)) {
      throw new ValidationRequestError({
        message: `Cannot delete ${lease.status} lease`,
        errorInfo: {
          status: [
            `Only DRAFT and CANCELLED leases can be deleted. This lease has status: ${lease.status}. Please cancel the lease first if you want to remove it.`,
          ],
        },
      });
    }

    const openCases = await this.findOpenCasesForLease(cuid, lease);
    if (openCases.length > 0) {
      throw new ValidationRequestError({
        message: 'Cannot delete a lease with open items',
        errorInfo: { openCases },
      });
    }

    const deleted = await lease.softDelete(new Types.ObjectId(userId));
    if (!deleted) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'delete lease' }),
      });
    }

    // Release the unit reservation when a draft lease is deleted
    if (lease.status === LeaseStatus.DRAFT && lease.property?.unitId) {
      await this.propertyUnitDAO.updateById(lease.property.unitId.toString(), {
        status: PropertyUnitStatusEnum.AVAILABLE,
      });
    }

    // Invalidate lease cache
    await this.leaseCache.invalidateLease(cuid, leaseId);
    await this.leaseCache.invalidateLeaseLists(cuid);

    return {
      success: true,
      data: true,
      message: t('common.success.deleted', { resource: 'Lease' }),
    };
  }

  /**
   * Staff only: whether the lease is theirs to manage — they manage or are assigned to its
   * property, or created it. Mirrors requireLeasePermission, which enforces it on writes.
   */
  private async isLeaseUnderUserControl(
    lease: ILeaseDocument,
    currentuser: ICurrentUser
  ): Promise<boolean> {
    if (currentuser.client.role !== ROLES.STAFF) return false;
    if (lease.createdBy?.toString() === currentuser.sub) return true;

    const propertyId = (lease.property?.id as any)?._id ?? lease.property?.id;
    if (!propertyId) return false;
    const property = await this.propertyDAO.findFirst(
      { _id: propertyId, cuid: lease.cuid, deletedAt: null },
      { projection: { managedBy: 1, assignedStaff: 1 } }
    );
    return (
      property?.managedBy?.toString() === currentuser.sub ||
      (property?.assignedStaff ?? []).some((staffId) => staffId.toString() === currentuser.sub)
    );
  }

  /**
   * Records still in progress against a lease that deleting it would orphan: unsettled
   * payments or refunds, unfinished inspections, open service requests for the tenant's
   * unit, a facility wallet balance, or a renewal in progress. One line per kind found.
   */
  private async findOpenCasesForLease(cuid: string, lease: ILeaseDocument): Promise<string[]> {
    const [openPayments, openInspections, openServiceRequests, walletBalance, openRenewal] =
      await Promise.all([
        this.paymentDAO.countDocuments({
          cuid,
          lease: lease._id,
          deletedAt: null,
          status: {
            $in: [
              PaymentRecordStatus.PENDING,
              PaymentRecordStatus.OVERDUE,
              PaymentRecordStatus.FAILED,
              PaymentRecordStatus.PROCESSING,
              PaymentRecordStatus.PENDING_REFUND,
            ],
          },
        }),
        this.inspectionDAO.countDocuments({
          cuid,
          leaseId: lease._id,
          deletedAt: null,
          status: {
            $in: [
              InspectionStatus.SCHEDULED,
              InspectionStatus.IN_PROGRESS,
              InspectionStatus.SUBMITTED,
              InspectionStatus.PENDING_REVIEW,
              InspectionStatus.DISPUTED,
            ],
          },
        }),
        lease.tenantId
          ? this.maintenanceRequestDAO.countDocuments({
              cuid,
              tenantId: lease.tenantId,
              propertyId: lease.property?.id,
              ...(lease.property?.unitId && { propertyUnitId: lease.property.unitId }),
              deletedAt: null,
              status: {
                $in: [
                  MaintenanceRequestStatus.PENDING,
                  MaintenanceRequestStatus.OPEN,
                  MaintenanceRequestStatus.ASSIGNED,
                  MaintenanceRequestStatus.IN_PROGRESS,
                  MaintenanceRequestStatus.AWAITING_INVOICE,
                ],
              },
            })
          : 0,
        this.facilityLedgerDAO.getBalance(cuid, lease.luid),
        this.leaseDAO.findOpenRenewalForLease(cuid, lease._id.toString()),
      ]);

    const openCases: string[] = [];
    if (openPayments > 0) openCases.push(`${openPayments} unsettled payment(s) or refund(s)`);
    if (openInspections > 0) openCases.push(`${openInspections} inspection(s) not yet finished`);
    if (openServiceRequests > 0) openCases.push(`${openServiceRequests} open service request(s)`);
    // Either direction blocks: money owed by the tenant, or a credit still owed back to them
    if (walletBalance !== 0)
      openCases.push('a facility wallet balance (owing or credit) to settle');
    if (openRenewal) openCases.push('a renewal in progress');
    return openCases;
  }

  /**
   * Terminate an active lease
   */
  async terminateLease(
    cuid: string,
    luid: string,
    terminationData: {
      reasonCode?: ILeaseTerminationData['reasonCode'];
      terminationDate: Date;
      terminationReason: string;
      moveOutDate?: Date;
      notes?: string;
    },
    ctx: IRequestContext
  ): IPromiseReturnedData<ILeaseDocument> {
    const currentUser = ctx.currentuser!;

    const lease = await this.leaseDAO.findFirst(
      { luid, cuid, deletedAt: null },
      { populate: ['tenantId', 'property.id'] }
    );

    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    // tenantId may be populated (full document) — extract _id when that's the case
    const tenantRef = (lease.tenantId as any)?._id ?? lease.tenantId;
    preventTenantConflict(currentUser.sub, tenantRef);

    if (lease.status !== LeaseStatus.ACTIVE) {
      throw new ValidationRequestError({
        message: `Cannot terminate ${lease.status} lease`,
        errorInfo: {
          status: [`Only ACTIVE leases can be terminated. Current status: ${lease.status}`],
        },
      });
    }

    const terminationDate = new Date(terminationData.terminationDate);

    const client = await this.clientDAO.getClientByCuid(cuid);
    const { warnings } = validateLeaseTermination(
      lease,
      terminationDate,
      terminationData.reasonCode,
      client?.settings?.timeZone
    );

    this.log.info(`Terminating lease ${luid}`, {
      terminationDate,
      reasonCode: terminationData.reasonCode,
      reason: terminationData.terminationReason,
      warnings,
    });

    const currentUserProfile = await this.profileDAO.findFirst(
      { user: new Types.ObjectId(currentUser.sub) },
      { select: 'personalInfo.firstName personalInfo.lastName' }
    );

    const userName = currentUserProfile
      ? `${currentUserProfile.personalInfo?.firstName || ''} ${currentUserProfile.personalInfo?.lastName || ''}`.trim()
      : currentUser.email || 'Unknown User';

    const terminatedLease = await this.leaseDAO.terminateLease(
      cuid,
      lease._id.toString(),
      {
        terminationDate,
        terminationReason: terminationData.terminationReason,
        moveOutDate: terminationData.moveOutDate,
        notes: terminationData.notes,
      },
      {
        userId: currentUser.sub,
        name: userName,
      }
    );

    if (!terminatedLease) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'terminate lease' }),
      });
    }

    await this.cancelRentChargesAfterTermination(cuid, terminatedLease._id, terminationDate);

    await this.leaseCache.invalidateLease(cuid, luid);
    await this.leaseCache.invalidateLeaseLists(cuid);
    await this.authCache?.invalidateCurrentUser(lease.tenantId.toString(), cuid);

    this.emitterService.emit(EventTypes.LEASE_TERMINATED, {
      leaseId: terminatedLease._id.toString(),
      luid: terminatedLease.luid,
      cuid,
      tenantId: terminatedLease.tenantId.toString(),
      propertyId: terminatedLease.property.id.toString(),
      propertyUnitId: terminatedLease.property.unitId?.toString(),
      terminationDate,
      terminationReason: terminationData.terminationReason,
      moveOutDate: terminationData.moveOutDate,
      terminatedBy: currentUser.sub,
    });

    this.emitterService.emit(EventTypes.LEASE_EXPIRED, {
      leaseId: terminatedLease._id.toString(),
      luid: terminatedLease.luid,
      cuid,
      tenantId: terminatedLease.tenantId.toString(),
      expiredAt: new Date(),
      reason: 'terminated',
    });

    try {
      const tenantProfile = await this.profileDAO.findFirst(
        { user: new Types.ObjectId(lease.tenantId) },
        { populate: 'user' }
      );

      if (tenantProfile && tenantProfile.user) {
        const tenantUser =
          typeof tenantProfile.user === 'object' ? (tenantProfile.user as any) : null;
        if (tenantUser?.uid) {
          await this.userCache.invalidateUserDetail(cuid, tenantUser.uid);
        }
        if (tenantUser && tenantUser.email) {
          const property = lease.property as any;
          const tenantName =
            `${tenantProfile.personalInfo?.firstName || ''} ${tenantProfile.personalInfo?.lastName || ''}`.trim() ||
            'Tenant';

          await this.mailerService.sendMail(
            {
              to: tenantUser.email,
              subject: 'Lease Termination Notice',
              data: {
                tenantName,
                leaseNumber: lease.leaseNumber,
                propertyAddress: property?.id?.address?.fullAddress || property?.id?.name || 'N/A',
                unitNumber: property?.unitId?.unitNumber || null,
                terminationDate: terminationDate.toISOString(),
                moveOutDate:
                  terminationData.moveOutDate?.toISOString() || terminationDate.toISOString(),
                terminationReason: terminationData.terminationReason,
                notes: terminationData.notes || null,
                leaseUrl: lease.leaseDocuments?.[0]?.url || '',
                propertyManagerEmail: envVariables.EMAIL.APP_EMAIL_ADDRESS,
                propertyManagerPhone: property?.id?.contactPhone || 'N/A',
                isUSProperty: this.isUSProperty(property?.id?.address?.country),
              },
            },
            MailType.LEASE_TERMINATED
          );

          this.log.info(`Termination email sent to tenant ${tenantUser.email}`);
        } else {
          this.log.warn('Tenant email not found for termination email', {
            leaseId: lease._id,
            tenantId: lease.tenantId,
          });
        }
      } else {
        this.log.warn('Tenant profile not found for termination email', {
          leaseId: lease._id,
          tenantId: lease.tenantId,
        });
      }
    } catch (error) {
      this.log.error('Failed to send termination email:', error);
      // Don't fail the whole operation if email fails
    }

    return {
      success: true,
      data: terminatedLease,
      message: t('common.success.updated', { resource: 'Lease' }),
    };
  }

  /**
   * Cancels rent, late-fee and facility top-up charges due after the termination date and voids their open
   * Stripe invoices so the tenant can no longer pay them. PROCESSING charges (bank debit
   * already submitted) are left to settle or fail via webhook. A charge whose invoice cannot
   * be voided stays open — cancelling it locally would hide a still-payable invoice.
   */
  private async cancelRentChargesAfterTermination(
    cuid: string,
    leaseId: Types.ObjectId,
    terminationDate: Date
  ): Promise<void> {
    const futureCharges = await this.paymentDAO.list(
      {
        cuid,
        lease: leaseId,
        paymentType: {
          $in: [
            PaymentRecordType.RENT,
            PaymentRecordType.LATE_FEE,
            PaymentRecordType.FACILITY_TOPUP,
          ],
        },
        status: {
          $in: [
            PaymentRecordStatus.PENDING,
            PaymentRecordStatus.OVERDUE,
            PaymentRecordStatus.PROCESSING,
          ],
        },
        dueDate: { $gt: terminationDate },
        deletedAt: null,
      },
      { limit: 500 }
    );

    const cancellableIds: Types.ObjectId[] = [];
    for (const charge of futureCharges.items) {
      if (charge.status === PaymentRecordStatus.PROCESSING) {
        this.log.warn('Charge after termination date is already processing — left to settle', {
          pytuid: charge.pytuid,
          leaseId: leaseId.toString(),
        });
        continue;
      }

      // Unpaid Paystack charges have nothing to void at the provider
      if (charge.gatewayPaymentId && !isPaystackReference(charge.gatewayPaymentId)) {
        const voidResult = this.paymentGatewayService
          ? await this.paymentGatewayService.cancelCharge(
              IPaymentGatewayProvider.STRIPE,
              charge.gatewayPaymentId
            )
          : { success: false, message: 'Payment gateway unavailable' };
        if (!voidResult.success) {
          this.log.error('Could not cancel Stripe charge after termination — left open', {
            pytuid: charge.pytuid,
            invoiceId: charge.gatewayPaymentId,
            message: voidResult.message,
          });
          continue;
        }
      }
      cancellableIds.push(charge._id as Types.ObjectId);
    }

    if (cancellableIds.length > 0) {
      await this.paymentDAO.updateMany(
        { _id: { $in: cancellableIds } },
        { $set: { status: PaymentRecordStatus.CANCELLED, cancelledAt: new Date() } }
      );
    }
  }

  /**
   * Queue lease PDF generation (called by controller)
   * Adds job to queue and returns immediately
   */
  async queueLeasePdfGeneration(
    leaseId: string,
    cuid: string,
    ctx: IRequestContext,
    templateType?: string
  ): Promise<{ success: boolean; jobId?: string | number; error?: string }> {
    try {
      const lease = await this.leaseDAO.findFirst({
        luid: leaseId,
        cuid,
        deletedAt: null,
      });
      if (!lease) {
        throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
      }

      const job = await queueLeasePdf(this.queueFactory, lease, ctx.currentuser?.sub || 'system', {
        templateType,
      });

      return {
        success: true,
        jobId: job?.id,
      };
    } catch (error) {
      this.log.error({ error, leaseId }, 'Failed to queue PDF generation');
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Manual activation: the manager records a lease signed outside the e-signature flow and
   * uploads the executed copy, which is stored as the lease's 'signed_lease' document.
   */
  async activateLease(
    cuid: string,
    luid: string,
    data: ILeaseActivationData,
    ctx: IRequestContext,
    signedDocument?: ExtractedMediaFile[]
  ): IPromiseReturnedData<ILeaseDocument> {
    const currentUser = ctx.currentuser!;
    validateUserRole(currentUser, PROPERTY_APPROVAL_ROLES, 'activate leases');

    const lease = await fetchLeaseByLuid(this.leaseDAO, luid, cuid);

    if (lease.status === LeaseStatus.ACTIVE) {
      throw new ValidationRequestError({
        message: 'Lease is already active',
        errorInfo: {
          status: ['This lease is already active. No action needed.'],
        },
      });
    }

    if (lease.signingMethod === 'electronic') {
      throw new ValidationRequestError({
        message: 'This lease is set up for electronic signing',
        errorInfo: {
          signingMethod: [
            'Cancel the e-signature request and switch the lease to manual signing before activating it manually.',
          ],
        },
      });
    }

    const isActivatable =
      lease.status === LeaseStatus.READY_FOR_SIGNATURE ||
      (lease.status === LeaseStatus.DRAFT && lease.approvalStatus === 'approved');
    if (!isActivatable) {
      enforceLeaseApprovalRequirement(lease, 'activate');
      throw new ValidationRequestError({
        message: `Cannot activate ${lease.status} lease`,
        errorInfo: {
          status: [
            `Cannot activate a lease with status: ${lease.status}. Only approved leases that are ready for signature can be activated.`,
          ],
        },
      });
    }

    enforceLeaseApprovalRequirement(lease, 'activate');
    validateLeaseReadyForActivation(lease);

    if (!signedDocument?.length) {
      throw new ValidationRequestError({
        message: 'The signed lease is required',
        errorInfo: { signedDocument: ['Upload the signed copy of the lease to activate it.'] },
      });
    }

    // Verification may have lapsed since the lease was drafted (e.g. a grace period expired)
    const leasingProperty = await this.propertyDAO.findFirst(
      { _id: lease.property.id, cuid, deletedAt: null },
      { select: LEASING_CHECK_SELECT }
    );
    if (!leasingProperty) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }
    assertPropertyLeasable(leasingProperty, { requireManagementAuth: false });

    // The signed copy is on the lease before it turns ACTIVE (the model requires a document)
    const signedLeaseDocument = await this.storeManualSignedLease(lease, signedDocument, ctx);

    const now = new Date();
    const signedDate = new Date(data.signedDate);
    const signatures = buildManualSignatures(
      lease,
      data.signedBy ?? [],
      currentUser.sub,
      signedDate
    );
    const notes = data.notes?.trim();

    const activatedLease = await this.leaseDAO.update(
      // Status in the filter: a concurrent activation finds nothing to update
      { _id: lease._id, status: lease.status },
      {
        $set: {
          status: LeaseStatus.ACTIVE,
          signingMethod: SigningMethod.MANUAL,
          signedDate,
          activatedAt: now,
          activatedBy: new Types.ObjectId(currentUser.sub),
          updatedAt: now,
          ...(data.moveInDate && { 'duration.moveInDate': new Date(data.moveInDate) }),
        },
        $push: {
          signatures: { $each: signatures },
          lastModifiedBy: {
            userId: new Types.ObjectId(currentUser.sub),
            name: currentUser.fullname || 'Property Manager',
            date: now,
            action: 'activated',
          },
          ...(notes && {
            internalNotes: {
              note: sanitizeHtml(notes),
              author: currentUser.fullname || 'Property Manager',
              authorId: new Types.ObjectId(currentUser.sub),
              timestamp: now,
            },
          }),
        },
      }
    );

    if (!activatedLease) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'activate lease' }),
      });
    }

    this.log.info(
      { luid, cuid, signerCount: signatures.length, documentKey: signedLeaseDocument.key },
      'Lease activated manually'
    );

    // Listeners create the first rent payment + deposit invoice, occupy the unit and notify
    await this.leaseSignatureService.announceLeaseActivated(activatedLease, {
      documentId: signedLeaseDocument.key || '',
      signers: signatures.map((signature) => ({
        name: signature.signerInfo?.name || '',
        email: signature.signerInfo?.email || '',
        role: signature.role,
        signedAt: signature.signedAt,
      })),
      completedAt: now,
    });

    // SMS notification to tenant
    this.smsService
      .sendToUser(
        cuid,
        activatedLease.tenantId.toString(),
        `Your lease ${activatedLease.leaseNumber || activatedLease.luid} is now active.`,
        SMSMessageType.LEASE_REMINDER
      )
      .catch((err: any) => {
        this.log.warn({ err }, 'SMS send failed (fire-and-forget)');
      });

    return {
      success: true,
      data: await this.withSignedDocuments(activatedLease),
      message: t('common.success.updated', { resource: 'Lease' }),
    };
  }

  /** Uploads the manager's signed copy and attaches it to the lease as 'signed_lease'. */
  private async storeManualSignedLease(
    lease: ILeaseDocument,
    signedDocument: ExtractedMediaFile[],
    ctx: IRequestContext
  ): Promise<UploadResult> {
    const actorId = ctx.currentuser!.sub;
    const leaseId = lease._id.toString();
    const [upload] = await this.mediaUploadService.uploadRequestFiles(
      { scannedFiles: signedDocument.slice(0, 1) },
      { resourceName: 'lease', resourceId: leaseId, fieldName: 'signedDocument', actorId }
    );
    if (!upload?.key) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'upload the signed lease' }),
      });
    }

    const signedLease: UploadResult = {
      ...upload,
      documentType: 'signed_lease',
      publicuid: lease.luid,
      resourceId: leaseId,
      filename: upload.filename || buildSignedLeaseFilename(lease.leaseNumber, 'manual'),
    };

    let updated: ILeaseDocument | null = null;
    try {
      updated = await this.leaseDAO.updateLeaseDocuments(
        leaseId,
        [signedLease],
        actorId,
        lease.cuid
      );
    } finally {
      if (!updated) await this.removeUploadsAfterFailedWrite([upload], leaseId);
    }
    return signedLease;
  }

  async uploadLeaseDocument(
    cuid: string,
    leaseId: string,
    document: UploadResult | undefined,
    uploadedBy: string
  ): IPromiseReturnedData<ILeaseDocument> {
    return this.leaseDocumentService.uploadLeaseDocument(cuid, leaseId, document, uploadedBy);
  }

  async getLeaseDocumentUrl(
    cuid: string,
    leaseId: string,
    viewer?: ICurrentUser
  ): IPromiseReturnedData<string> {
    return this.leaseDocumentService.getLeaseDocumentUrl(cuid, leaseId, viewer);
  }

  async removeLeaseDocument(
    cuid: string,
    leaseId: string,
    userId: string
  ): IPromiseReturnedData<ILeaseDocument> {
    return this.leaseDocumentService.removeLeaseDocument(cuid, leaseId, userId);
  }

  /**
   * Delegate to LeaseSignatureService
   */
  async cancelSignature(
    cuid: string,
    leaseId: string,
    userId: string
  ): IPromiseReturnedData<ILeaseDocument> {
    return this.leaseSignatureService.cancelSignature(cuid, leaseId, userId);
  }

  /**
   * Delegate to LeaseSignatureService
   */
  async getSignatureDetails(cuid: string, leaseId: string): IPromiseReturnedData<any> {
    return this.leaseSignatureService.getSignatureDetails(cuid, leaseId);
  }

  async generateLeasePreview(cuid: string, luid: string) {
    this.log.info(`Generating preview from existing lease ${luid} for client ${cuid}`);

    const lease = await this.leaseDAO.findFirst(
      { luid, cuid, deletedAt: null },
      {
        populate: ['tenantInfo', 'propertyInfo', 'propertyUnitInfo'],
      }
    );

    if (!lease) {
      throw new BadRequestError({ message: 'Lease not found' });
    }

    const property = await this.propertyDAO.findFirst(
      { _id: lease.property.id, cuid, deletedAt: null },
      {
        select: '+owner +authorization',
      }
    );

    if (!property) {
      throw new BadRequestError({ message: 'Property not found' });
    }

    const propertyId =
      typeof lease.property.id === 'string' ? lease.property.id : lease.property.id.toString();
    const landlordInfo = await buildLandlordInfo(
      cuid,
      propertyId,
      {
        clientDAO: this.clientDAO,
        propertyDAO: this.propertyDAO,
        profileDAO: this.profileDAO,
      },
      { requireManagementAuth: true }
    );

    const baseData = {
      leaseNumber: lease.leaseNumber,
      templateType: lease.templateType,
      currentDate: new Date().toISOString(),
      ...getLeaseJurisdictionTerms(property.address, lease.templateType),

      tenantName: lease.tenantInfo?.fullname || '',
      tenantEmail: lease.tenantInfo?.email || '',
      tenantPhone: lease.tenantInfo?.phoneNumber || '',
      coTenants: lease.coTenants?.map((ct) => ({
        name: ct.name,
        email: ct.email,
        phone: ct.phone,
        occupation: ct.occupation,
      })),

      startDate: lease.duration.startDate.toISOString(),
      endDate: lease.duration.endDate.toISOString(),
      leaseType: lease.type,

      rentAmount: lease.fees.rentAmount,
      securityDeposit: lease.fees.securityDeposit,
      rentDueDay: lease.fees.rentDueDay,
      currency: lease.fees.currency,
      acceptedPaymentMethod: lease.fees.acceptedPaymentMethod,
      lateFee: {
        amount: lease.fees.lateFeeAmount || 0,
        type: lease.fees.lateFeeType || 'fixed',
        percentage: lease.fees.lateFeePercentage || 0,
        lateFeesGracePeriod: lease.fees.lateFeeDays || DEFAULT_LATE_FEE_GRACE_DAYS,
      },

      petPolicy: lease.petPolicy,
      renewalOptions: lease.renewalOptions,
      legalTerms: lease.legalTerms,
      utilitiesIncluded: lease.utilitiesIncluded,
      signingMethod: lease.signingMethod || SigningMethod.MANUAL,
      requiresNotarization: true,

      managementFee:
        lease.includeManagementFee && Number(property.fees?.managementFees ?? 0) > 0
          ? {
              amount: property.fees.managementFees,
              formatted: FinancialCalculator.formatCurrency(
                property.fees.managementFees as number,
                lease.fees.currency || 'USD'
              ),
            }
          : null,

      ...landlordInfo,
      propertyName: property.name,
      propertyType: property.propertyType,
      propertySpecs: property.specifications,
      propertyAddress: lease.property.address,
      unitNumber: (lease as any).propertyUnitInfo?.unitNumber || 'N/A',
    };

    return baseData;
  }

  async getExpiringLeases(
    cuid: string,
    daysThreshold: number = 30
  ): IPromiseReturnedData<ILeaseDocument[]> {
    if (!cuid) {
      throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
    }

    if (daysThreshold <= 0 || !Number.isInteger(daysThreshold) || daysThreshold > 365) {
      throw new BadRequestError({ message: 'Invalid days threshold provided.' });
    }

    const leases = await this.leaseDAO.getExpiringLeases(cuid, daysThreshold);

    return {
      success: true,
      message: `Found ${leases.length} lease(s) expiring within ${daysThreshold} days`,
      data: leases,
    };
  }

  async getLeaseStats(
    cuid: string,
    filters: { pid?: string; startDate?: Date; endDate?: Date } = {},
    currentuser?: ICurrentUser
  ): IPromiseReturnedData<any> {
    this.log.info(`Getting lease statistics for client ${cuid}`, { filters });

    try {
      const { pid, startDate, endDate } = filters;
      const statsFilters: Record<string, unknown> = {};
      // A tenant only ever counts their own leases, never the whole portfolio
      if (currentuser?.client?.role === IUserRole.TENANT) {
        statsFilters.tenantId = new Types.ObjectId(currentuser.sub);
      }
      // Leases whose term overlaps the requested window
      if (endDate) statsFilters['duration.startDate'] = { $lte: endDate };
      if (startDate) statsFilters['duration.endDate'] = { $gte: startDate };
      // The property is named by its pid; the lease stores its ObjectId
      if (pid) {
        const property = await this.propertyDAO.findFirst(
          { pid, cuid, deletedAt: null },
          { projection: '_id' }
        );
        if (!property) {
          throw new BadRequestError({
            message: t('common.errors.notFound', { resource: 'Property' }),
          });
        }
        statsFilters['property.id'] = property._id;
      }

      const stats = await this.leaseDAO.getLeaseStats(cuid, statsFilters);

      return {
        success: true,
        message: t('common.success.retrieved', { resource: 'Lease statistics' }),
        data: stats,
      };
    } catch (error) {
      this.log.error({ error, cuid }, 'Failed to get lease statistics');
      throw error;
    }
  }

  /**
   * Update lease with uploaded document information
   */
  async updateLeaseDocuments(
    leaseId: string,
    uploadResults: UploadResult[],
    userId: string
  ): Promise<ISuccessReturnData> {
    return this.leaseDocumentService.updateLeaseDocuments(leaseId, uploadResults, userId);
  }

  /**
   * Get pending lease approvals (admin/manager only)
   */
  async getPendingLeaseApprovals(
    cuid: string,
    currentuser: any,
    pagination: any
  ): Promise<ISuccessReturnData> {
    const userRole = currentuser.client.role;
    if (!PROPERTY_APPROVAL_ROLES.includes(convertUserRoleToEnum(userRole))) {
      throw new InvalidRequestError({
        message: 'You are not authorized to view pending approvals.',
      });
    }

    const filters = { approvalStatus: 'pending' as const };
    const leases = await this.leaseDAO.getFilteredLeases(cuid, filters, pagination);

    return {
      success: true,
      data: {
        items: leases.items,
        pagination: leases.pagination,
      },
      message: t('common.success.retrieved', { resource: 'Pending lease approvals' }),
    };
  }

  /**
   * Approve a pending lease
   */
  async approveLease(
    cuid: string,
    leaseId: string,
    currentuser: any,
    notes?: string
  ): Promise<ISuccessReturnData> {
    const userRole = currentuser.client.role;
    if (!PROPERTY_APPROVAL_ROLES.includes(convertUserRoleToEnum(userRole))) {
      throw new InvalidRequestError({
        message: 'You are not authorized to approve leases.',
      });
    }

    const lease = await this.leaseDAO.findFirst({
      luid: leaseId,
      cuid,
      deletedAt: null,
    });

    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    // A draft renewal is approved for signature (status change + PDF), not just flagged approved
    if (lease.status === LeaseStatus.DRAFT_RENEWAL) {
      const result = await this.leaseRenewalService.approveRenewalForSignature(
        cuid,
        leaseId,
        currentuser
      );
      await this.leaseCache.invalidateLease(cuid, leaseId);
      await this.leaseCache.invalidateLeaseLists(cuid);
      return result;
    }

    if (lease.approvalStatus === 'approved' && !lease.pendingChanges) {
      throw new InvalidRequestError({
        message: 'Lease is already approved and has no pending changes.',
      });
    }

    const approvalEntry = {
      action: 'approved' as const,
      actor: currentuser.sub,
      timestamp: new Date(),
      ...(notes && { notes }),
    };

    const updateData: any = {
      $push: { approvalDetails: approvalEntry },
      $set: {
        approvalStatus: 'approved',
        ...(lease.status === LeaseStatus.DRAFT &&
          !lease.pendingChanges && {
            status: LeaseStatus.READY_FOR_SIGNATURE,
          }),
        lastModifiedBy: [
          {
            userId: currentuser.sub,
            name: currentuser.fullname,
            date: new Date(),
            action: 'updated',
          },
        ],
      },
    };

    if (lease.pendingChanges) {
      Object.keys(lease.pendingChanges).forEach((key) => {
        if (key !== 'updatedBy' && key !== 'updatedAt' && key !== 'displayName') {
          updateData.$set[key] = lease.pendingChanges![key];
        }
      });
      updateData.$set.pendingChanges = null;
    }

    const updatedLease = await this.leaseDAO.update(
      { luid: leaseId, cuid, deletedAt: null },
      updateData
    );

    const originalRequesterId = (lease.createdBy as Types.ObjectId).toString();
    if (originalRequesterId && originalRequesterId !== currentuser.sub) {
      try {
        await this.notificationService.notifyApprovalDecision(
          {
            resourceId: updatedLease!._id.toString(),
            resourceUid: updatedLease!.luid,
            resourceName: `Lease ${updatedLease!.leaseNumber}`,
          },
          currentuser.sub,
          cuid,
          'approved',
          originalRequesterId,
          notes,
          {
            tenantId: lease.tenantId?.toString(),
            propertyAddress: lease.property?.address,
            hadPendingChanges: !!lease.pendingChanges,
          }
        );
        this.log.info('Lease approval notification sent to creator', {
          leaseId,
          originalRequesterId,
        });
      } catch (notificationError) {
        this.log.error('Failed to send lease approval notification', {
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
          leaseId,
        });
      }
    }

    this.log.info('Lease approved successfully', {
      leaseId,
      approvedBy: currentuser.sub,
    });

    // Invalidate lease cache
    await this.leaseCache.invalidateLease(cuid, leaseId);
    await this.leaseCache.invalidateLeaseLists(cuid);

    return {
      success: true,
      data: updatedLease,
      message: t('common.success.updated', { resource: 'Lease' }),
    };
  }

  /**
   * Reject a pending lease
   */
  async rejectLease(
    cuid: string,
    leaseId: string,
    currentuser: any,
    reason: string
  ): Promise<ISuccessReturnData> {
    const userRole = currentuser.client.role;
    if (!PROPERTY_APPROVAL_ROLES.includes(convertUserRoleToEnum(userRole))) {
      throw new InvalidRequestError({
        message: 'You are not authorized to reject leases.',
      });
    }

    if (!reason) {
      throw new BadRequestError({
        message: t('common.errors.required', { field: 'Rejection reason' }),
      });
    }

    const lease = await this.leaseDAO.findFirst({
      luid: leaseId,
      cuid,
      deletedAt: null,
    });

    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    const approvalEntry = {
      action: 'rejected' as const,
      actor: currentuser.sub,
      timestamp: new Date(),
      notes: reason,
    };

    const updatedLease = await this.leaseDAO.update(
      { luid: leaseId, cuid, deletedAt: null },
      {
        $push: { approvalDetails: approvalEntry },
        $set: {
          approvalStatus: 'rejected',
          pendingChanges: null,
        },
      }
    );

    // Send notification to staff with rejection reason
    const originalRequesterId = (lease.createdBy as Types.ObjectId).toString();
    if (originalRequesterId && originalRequesterId !== currentuser.sub) {
      try {
        await this.notificationService.notifyApprovalDecision(
          {
            resourceId: updatedLease!._id.toString(),
            resourceUid: updatedLease!.luid,
            resourceName: `Lease ${updatedLease!.leaseNumber}`,
          },
          currentuser.sub,
          cuid,
          'rejected',
          originalRequesterId,
          reason,
          {
            tenantId: lease.tenantId?.toString(),
            propertyAddress: lease.property?.address,
            hadPendingChanges: !!lease.pendingChanges,
          }
        );
        this.log.info('Lease rejection notification sent to creator', {
          leaseId,
          originalRequesterId,
        });
      } catch (notificationError) {
        this.log.error('Failed to send lease rejection notification', {
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
          leaseId,
        });
      }
    }

    this.log.info('Lease rejected', {
      leaseId,
      rejectedBy: currentuser.sub,
      reason,
    });

    await this.leaseCache.invalidateLease(cuid, leaseId);
    await this.leaseCache.invalidateLeaseLists(cuid);

    return {
      success: true,
      data: updatedLease,
      message: t('common.success.updated', { resource: 'Lease' }),
    };
  }

  async bulkApproveLeases(
    cuid: string,
    leaseIds: string[],
    currentuser: any
  ): Promise<ISuccessReturnData> {
    const userRole = currentuser.client.role;
    if (!PROPERTY_APPROVAL_ROLES.includes(convertUserRoleToEnum(userRole))) {
      throw new InvalidRequestError({
        message: 'You are not authorized to bulk approve leases.',
      });
    }

    const approvalEntry = {
      action: 'approved' as const,
      actor: currentuser.sub,
      timestamp: new Date(),
      notes: 'Bulk approved',
    };

    const updateData = {
      $push: { approvalDetails: approvalEntry },
      $set: {
        approvalStatus: 'approved',
        pendingChanges: null,
      },
    };

    const result = await this.leaseDAO.updateMany(
      {
        luid: { $in: leaseIds },
        cuid,
        deletedAt: null,
        approvalStatus: 'pending',
      },
      updateData
    );

    this.log.info('Leases bulk approved', {
      count: result.modifiedCount,
      approvedBy: currentuser.sub,
    });

    await this.leaseCache.invalidateLeaseLists(cuid);

    return {
      success: true,
      data: { modifiedCount: result.modifiedCount },
      message: `${result.modifiedCount} lease(s) approved successfully`,
    };
  }

  async bulkRejectLeases(
    cuid: string,
    leaseIds: string[],
    currentuser: any,
    reason: string
  ): Promise<ISuccessReturnData> {
    const userRole = currentuser.client.role;
    if (!PROPERTY_APPROVAL_ROLES.includes(convertUserRoleToEnum(userRole))) {
      throw new InvalidRequestError({
        message: 'You are not authorized to bulk reject leases.',
      });
    }

    if (!reason) {
      throw new BadRequestError({
        message: t('common.errors.required', { field: 'Rejection reason' }),
      });
    }

    const approvalEntry = {
      action: 'rejected' as const,
      actor: currentuser.sub,
      timestamp: new Date(),
      notes: reason,
    };

    const updateData = {
      $push: { approvalDetails: approvalEntry },
      $set: {
        approvalStatus: 'rejected',
        pendingChanges: null,
      },
    };

    const result = await this.leaseDAO.updateMany(
      {
        luid: { $in: leaseIds },
        cuid,
        deletedAt: null,
        approvalStatus: 'pending',
      },
      updateData
    );

    this.log.info('Leases bulk rejected', {
      count: result.modifiedCount,
      rejectedBy: currentuser.sub,
      reason,
    });

    await this.leaseCache.invalidateLeaseLists(cuid);

    return {
      success: true,
      data: { modifiedCount: result.modifiedCount },
      message: `${result.modifiedCount} lease(s) rejected`,
    };
  }

  registerEventListeners(): void {
    this.emitterService.on(
      EventTypes.LEASE_ESIGNATURE_COMPLETED,
      this.handleLeaseActivatedEmail.bind(this)
    );
  }

  /**
   * Send PDF generation status notification to lease creator
   * @param lease - Lease document
   * @param cuid - Client ID
   * @param status - Generation status: 'started', 'completed', or 'failed'
   * @param errorMessage - Error message if status is 'failed'
   */
  async notifyPdfGenerationStatus(
    lease: ILeaseDocument,
    cuid: string,
    status: 'started' | 'completed' | 'failed',
    errorMessage?: string
  ): Promise<void> {
    try {
      const createdById = lease.createdBy as Types.ObjectId;
      const leaseNumber = lease.leaseNumber || `Lease-${lease._id}`;

      let messageKey:
        | 'lease.pdfGenerationStarted'
        | 'lease.pdfGenerated'
        | 'lease.pdfGenerationFailed';
      let notificationType: import('@interfaces/notification.interface').NotificationTypeEnum;
      let notificationPriority: import('@interfaces/notification.interface').NotificationPriorityEnum;

      if (status === 'started') {
        messageKey = 'lease.pdfGenerationStarted';
        notificationType = NotificationTypeEnum.INFO;
        notificationPriority = NotificationPriorityEnum.LOW;
      } else if (status === 'completed') {
        messageKey = 'lease.pdfGenerated';
        notificationType = NotificationTypeEnum.SUCCESS;
        notificationPriority = NotificationPriorityEnum.MEDIUM;
      } else {
        messageKey = 'lease.pdfGenerationFailed';
        notificationType = NotificationTypeEnum.ERROR;
        notificationPriority = NotificationPriorityEnum.HIGH;
      }

      const variables: Record<string, any> = {
        leaseNumber,
        ...(errorMessage && { errorMessage }),
      };

      await this.notificationService.createNotificationFromTemplate(
        messageKey,
        variables,
        createdById.toString(),
        notificationType,
        notificationPriority,
        cuid,
        createdById.toString(),
        {
          resourceName: ResourceContext.LEASE,
          resourceUid: lease.luid,
          resourceId: lease._id.toString(),
          metadata: {
            leaseNumber,
            status,
          },
        }
      );

      this.log.info(`Sent PDF generation ${status} notification for lease ${lease._id}`, {
        leaseId: lease._id,
        leaseNumber,
        recipientId: createdById,
        status,
      });
    } catch (error) {
      this.log.error('Failed to send PDF generation notification', {
        leaseId: lease._id,
        status,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      // Don't throw - notification failure shouldn't break PDF generation flow
    }
  }

  /**
   * Validates lease data and collects all validation errors
   * @param cuid - Client ID
   * @param leaseData - Lease form data to validate
   * @param validationErrors - Object to collect validation errors
   * @returns Object with hasErrors boolean and errors record
   */
  private async validateLeaseData(
    cuid: string,
    leaseData: ILeaseRequestData,
    propertyRecord: IPropertyDocument
  ): Promise<{
    hasErrors: boolean;
    errors: Record<string, string[]>;
    tenantInfo?: {
      tenantId: Types.ObjectId;
      useInvitationIdAsTenantId: boolean;
      pendingTenantEmail?: string;
    } | null;
    // ObjectIds resolved from the request's unit puid and manager uid
    unitId?: Types.ObjectId;
    managedById?: Types.ObjectId;
    propertyInfo?: {
      id: string;
      address: string;
      unitId: string | null;
      propertyType?: string;
      name?: string;
      unitNumber?: string;
      specifications?: {
        totalArea?: number;
        bedrooms?: number;
        bathrooms?: number;
        parkingSpaces?: number;
        floors?: number;
      };
    };
  }> {
    const validationErrors: Record<string, string[]> = {};
    let tenantInfo: {
      tenantId: Types.ObjectId;
      useInvitationIdAsTenantId: boolean;
      pendingTenantEmail?: string;
    } | null = null;

    if (leaseData.tenantInfo.uid) {
      // A tenant can belong to several clients; their active one need not be this client
      const user = await this.userDAO.findFirst({
        uid: leaseData.tenantInfo.uid,
        'cuids.cuid': cuid,
        deletedAt: null,
      });

      if (!user) {
        if (!validationErrors['tenantInfo.uid']) validationErrors['tenantInfo.uid'] = [];
        validationErrors['tenantInfo.uid'].push(
          t('common.errors.notFound', { resource: 'Tenant' })
        );
      } else {
        const clientAccess = user.cuids.find((c) => c.cuid === cuid);
        if (!clientAccess || !clientAccess.roles.includes('tenant')) {
          if (!validationErrors['tenantInfo.uid']) validationErrors['tenantInfo.uid'] = [];
          validationErrors['tenantInfo.uid'].push(t('common.errors.invalidUserRole'));
        } else {
          tenantInfo = {
            tenantId: user._id,
            useInvitationIdAsTenantId: false,
          };
        }
      }
    } else if (leaseData.tenantInfo.email) {
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        if (!validationErrors['client']) validationErrors['client'] = [];
        validationErrors['client'].push(t('common.errors.notFound', { resource: 'Client' }));
      } else {
        const invitation = await this.invitationDAO.findFirst({
          inviteeEmail: leaseData.tenantInfo.email.toLowerCase(),
          clientId: client.id,
          role: IUserRole.TENANT,
        });

        if (!invitation) {
          if (leaseData.tenantInfo.firstName && leaseData.tenantInfo.lastName) {
            this.log.info('No existing invitation found, will create lease with temp tenant ID', {
              email: leaseData.tenantInfo.email,
            });
            tenantInfo = {
              tenantId: new Types.ObjectId(),
              useInvitationIdAsTenantId: true,
              pendingTenantEmail: leaseData.tenantInfo.email.toLowerCase(), // For orphaned lease detection
            };
          } else {
            if (!validationErrors['tenantInfo.email']) validationErrors['tenantInfo.email'] = [];
            validationErrors['tenantInfo.email'].push(
              `No tenant record found for '${leaseData.tenantInfo.email}'. Please provide firstName and lastName to send an invitation.`
            );
          }
        } else if (['pending', 'draft', 'sent'].includes(invitation.status)) {
          tenantInfo = {
            tenantId: invitation._id,
            useInvitationIdAsTenantId: true,
          };

          this.log.info('Lease using invitation ID as temporary tenant', {
            email: leaseData.tenantInfo.email,
            invitationId: invitation._id.toString(),
            invitationStatus: invitation.status,
          });
        } else {
          if (!validationErrors['tenantInfo.email']) validationErrors['tenantInfo.email'] = [];
          validationErrors['tenantInfo.email'].push(
            `Invitation status is '${invitation.status}'. Cannot create lease.`
          );
        }
      }
    } else {
      if (!validationErrors['tenantInfo']) validationErrors['tenantInfo'] = [];
      validationErrors['tenantInfo'].push('Either tenant ID or email is required');
    }

    let unit = null;
    const requestedPuid = leaseData.property.puid;

    if (!propertyRecord) {
      if (!validationErrors['property.pid']) validationErrors['property.pid'] = [];
      validationErrors['property.pid'].push(t('common.errors.notFound', { resource: 'Property' }));
    } else {
      const isMultiUnit = PropertyTypeManager.supportsMultipleUnits(propertyRecord.propertyType);

      if (isMultiUnit && !requestedPuid) {
        if (!validationErrors['property.puid']) validationErrors['property.puid'] = [];
        validationErrors['property.puid'].push(
          `Unit ID is required for ${propertyRecord.propertyType} properties`
        );
      } else if (requestedPuid) {
        unit = await this.propertyUnitDAO.findFirst({
          puid: requestedPuid,
          propertyId: propertyRecord._id,
          cuid,
          deletedAt: null,
        });

        if (!unit) {
          if (!validationErrors['property.puid']) validationErrors['property.puid'] = [];
          validationErrors['property.puid'].push(
            'Unit not found or does not belong to this property'
          );
        } else if (isMultiUnit) {
          if (unit.status === PropertyUnitStatusEnum.OCCUPIED) {
            if (!validationErrors['property.puid']) validationErrors['property.puid'] = [];
            validationErrors['property.puid'].push(
              'Unit is currently occupied and cannot be leased'
            );
          } else if (unit.status === PropertyUnitStatusEnum.RESERVED) {
            if (!validationErrors['property.puid']) validationErrors['property.puid'] = [];
            validationErrors['property.puid'].push(
              'Unit already has a draft lease and cannot be leased again until that draft is deleted'
            );
          } else if (
            unit.status === PropertyUnitStatusEnum.MAINTENANCE ||
            unit.status === PropertyUnitStatusEnum.INACTIVE
          ) {
            if (!validationErrors['property.puid']) validationErrors['property.puid'] = [];
            validationErrors['property.puid'].push(
              'Unit status indicates it cannot be leased at this time'
            );
          }
        }
      }
    }
    const unitId = unit?._id as Types.ObjectId | undefined;

    let managedById: Types.ObjectId | undefined;
    if (leaseData.property.managedBy) {
      const managerIds = await getUserIdsByUid(
        this.userDAO,
        cuid,
        [leaseData.property.managedBy],
        ROLE_GROUPS.EMPLOYEE_ROLES
      );
      managedById = managerIds.get(leaseData.property.managedBy);
      if (!managedById) {
        if (!validationErrors['property.managedBy']) validationErrors['property.managedBy'] = [];
        validationErrors['property.managedBy'].push(LEASE_MANAGER_NOT_EMPLOYEE_MESSAGE);
      }
    }

    if (
      leaseData.duration.endDate &&
      new Date(leaseData.duration.endDate) <= new Date(leaseData.duration.startDate)
    ) {
      if (!validationErrors['duration.endDate']) validationErrors['duration.endDate'] = [];
      validationErrors['duration.endDate'].push(t('lease.errors.endDateMustBeAfterStartDate'));
    }
    if (
      leaseData.duration.moveInDate &&
      new Date(leaseData.duration.moveInDate) < new Date(leaseData.duration.startDate)
    ) {
      if (!validationErrors['duration.moveInDate']) validationErrors['duration.moveInDate'] = [];
      validationErrors['duration.moveInDate'].push(
        t('lease.errors.moveInDateMustBeOnOrAfterStartDate')
      );
    }

    if (leaseData.fees.rentAmount <= 0 || isNaN(leaseData.fees.rentAmount)) {
      if (!validationErrors['fees.rentAmount']) validationErrors['fees.rentAmount'] = [];
      validationErrors['fees.rentAmount'].push(t('lease.errors.rentMustBePositive'));
    }

    const baseRentCents = unitId ? unit?.fees?.rentAmount : propertyRecord.fees?.rentAmount;

    if (baseRentCents && Number(baseRentCents) > 0) {
      const proposedRentCents = FinancialCalculator.stringToCents(leaseData.fees.rentAmount);
      if (Number(proposedRentCents) < Number(baseRentCents)) {
        if (!validationErrors['fees.rentAmount']) validationErrors['fees.rentAmount'] = [];
        validationErrors['fees.rentAmount'].push(
          `Monthly rent cannot be lower than the base rental fee of ${FinancialCalculator.centsToDisplay(Number(baseRentCents))}`
        );
      }
    }

    if (leaseData.fees.securityDeposit < 0 || isNaN(leaseData.fees.securityDeposit)) {
      if (!validationErrors['fees.securityDeposit']) validationErrors['fees.securityDeposit'] = [];
      validationErrors['fees.securityDeposit'].push(t('lease.errors.depositCannotBeNegative'));
    }
    if (leaseData.fees.rentDueDay < 1 || leaseData.fees.rentDueDay > 31) {
      if (!validationErrors['fees.rentDueDay']) validationErrors['fees.rentDueDay'] = [];
      validationErrors['fees.rentDueDay'].push(t('lease.errors.rentDueDayMustBeBetween1And31'));
    }
    if (leaseData.fees.lateFeeType === 'percentage' && !leaseData.fees.lateFeePercentage) {
      if (!validationErrors['fees.lateFeePercentage'])
        validationErrors['fees.lateFeePercentage'] = [];
      validationErrors['fees.lateFeePercentage'].push(
        'Late fee percentage is required when late fee type is percentage'
      );
    }

    const overlappingLeases = await this.leaseDAO.checkOverlappingLeases(
      cuid,
      propertyRecord._id.toString(),
      unitId?.toString(),
      new Date(leaseData.duration.startDate),
      leaseData.duration.endDate ? new Date(leaseData.duration.endDate) : new Date('2099-12-31')
    );

    if (overlappingLeases.length > 0) {
      if (!validationErrors['lease']) validationErrors['lease'] = [];
      validationErrors['lease'].push(t('lease.errors.overlappingLease'));
    }

    return {
      hasErrors: Object.keys(validationErrors).length > 0,
      errors: validationErrors,
      tenantInfo: tenantInfo || null,
      unitId,
      managedById,
      propertyInfo: {
        id: propertyRecord._id.toString(),
        unitId: unitId?.toString() || null,
        address:
          (typeof propertyRecord?.address === 'string'
            ? propertyRecord?.address
            : propertyRecord?.address?.fullAddress) || '',
        propertyType: propertyRecord?.propertyType,
        name: propertyRecord?.name,
        unitNumber: unit?.unitNumber,
        specifications: propertyRecord
          ? {
              totalArea:
                unit?.specifications?.totalArea || propertyRecord.specifications?.totalArea,
              bedrooms: unit?.specifications?.bedrooms || propertyRecord.specifications?.bedrooms,
              bathrooms:
                unit?.specifications?.bathrooms || propertyRecord.specifications?.bathrooms,
              parkingSpaces: propertyRecord.specifications?.parkingSpaces,
              floors: propertyRecord.specifications?.floors,
            }
          : undefined,
      },
    };
  }

  /**
   * Handle lease activation email sending
   * Triggered by LEASE_ESIGNATURE_COMPLETED event (both e-signature and manual activation)
   */
  private async handleLeaseActivatedEmail(payload: {
    leaseId: string;
    luid: string;
    cuid: string;
  }): Promise<void> {
    try {
      const { leaseId, luid, cuid } = payload;
      const lease = await this.leaseDAO.findFirst(
        {
          _id: new Types.ObjectId(leaseId),
          cuid,
          deletedAt: null,
        },
        {
          populate: [{ path: 'property.id' }, { path: 'property.unitId' }],
        }
      );

      if (!lease) {
        this.log.warn('Lease not found for activation email', { leaseId, cuid });
        return;
      }

      const tenantProfile = await this.profileDAO.findFirst(
        { user: new Types.ObjectId(lease.tenantId) },
        { populate: 'user' }
      );

      if (!tenantProfile || !tenantProfile.user) {
        this.log.warn('Tenant profile not found for activation email', {
          leaseId,
          tenantId: lease.tenantId,
        });
        return;
      }

      const tenantUser =
        typeof tenantProfile.user === 'object' ? (tenantProfile.user as any) : null;
      if (!tenantUser || !tenantUser.email) {
        this.log.warn('Tenant email not found for activation email', {
          leaseId,
          tenantId: lease.tenantId,
        });
        return;
      }

      const property = lease.property as any;
      const tenantName =
        `${tenantProfile.personalInfo?.firstName || ''} ${tenantProfile.personalInfo?.lastName || ''}`.trim() ||
        'Tenant';

      // Send activation email
      await this.mailerService.sendMail(
        {
          to: tenantUser.email,
          subject: 'Your Lease is Now Active!',
          data: {
            tenantName,
            leaseNumber: lease.leaseNumber,
            propertyAddress: property?.id?.address?.fullAddress || property?.id?.name || 'N/A',
            unitNumber: property?.unitId?.unitNumber || null,
            startDate: lease.duration.startDate.toISOString(),
            endDate: lease.duration.endDate.toISOString(),
            rentAmount: FinancialCalculator.formatCurrency(
              lease.fees.rentAmount,
              lease.fees.currency
            ),
            firstPaymentDate: lease.duration.startDate.toLocaleDateString(),
            securityDepositInfo: lease.fees.securityDeposit
              ? FinancialCalculator.formatCurrency(lease.fees.securityDeposit, lease.fees.currency)
              : 'N/A',
            leaseUrl: lease.leaseDocuments?.[0]?.url || '',
            propertyManagerEmail: envVariables.EMAIL.APP_EMAIL_ADDRESS,
            propertyManagerPhone: property?.id?.contactPhone || 'N/A',
            isUSProperty: this.isUSProperty(property?.id?.address?.country),
          },
        },
        MailType.LEASE_ACTIVATED
      );

      this.log.info(`Lease activation email sent successfully to ${tenantUser.email}`, {
        leaseId,
        luid,
      });
    } catch (error) {
      this.log.error('Failed to send lease activation email', {
        error: error instanceof Error ? error.message : 'Unknown error',
        payload,
      });
      // Don't fail the whole operation if email fails
    }
  }

  /**
   * Delegate to LeaseSignatureService
   */
  async handleESignatureWebhook(
    eventType: string,
    documentId: string,
    data: any,
    processedData?: ProcessedWebhookData
  ): Promise<void> {
    return this.leaseSignatureService.handleESignatureWebhook(
      eventType,
      documentId,
      data,
      processedData
    );
  }

  /**
   * Delegate to LeaseSignatureService
   */
  async revokeLease(leaseId: string, reason: string): Promise<void> {
    return this.leaseSignatureService.revokeLease(leaseId, reason);
  }

  /**
   * Process expiring leases and send notifications to tenants
   * Sends at 30, 14, and 7 days before expiry (only once per threshold)
   */
  async processExpiringLeases(): Promise<void> {
    const expiryThresholds = LEASE_CONSTANTS.EXPIRY_THRESHOLDS;
    this.log.info('Starting processExpiringLeases cron job');

    try {
      for (const threshold of expiryThresholds) {
        this.log.info(`Checking for leases expiring in ${threshold.days} days`);

        const startDate = dayjs()
          .add(threshold.days - 1, 'days')
          .startOf('day')
          .toDate();
        const endDate = dayjs()
          .add(threshold.days + 1, 'days')
          .endOf('day')
          .toDate();

        const leases = iterateInPages<ILeaseDocument>(
          this.leaseDAO,
          {
            status: LeaseStatus.ACTIVE,
            'duration.endDate': {
              $gte: startDate,
              $lte: endDate,
            },
            deletedAt: null,
          },
          { populate: ['tenantInfo', 'propertyInfo', 'propertyUnitInfo'] }
        );

        for await (const lease of leases) {
          try {
            // Check if expiry notice already sent for this threshold
            const alreadySent = await this.notificationService.hasLeaseExpiryNoticeBeenSent(
              lease._id,
              threshold.name,
              NotificationTypeEnum.LEASE
            );

            if (alreadySent) {
              this.log.info(`Skipping lease ${lease.luid} - ${threshold.name} already sent`);
              continue;
            }

            await this.notifyLeaseExpiry(lease, threshold.days, threshold.name);

            this.log.info(
              `Sent ${threshold.name} for lease ${lease.luid} (${threshold.days} days remaining)`
            );
          } catch (error) {
            this.log.error(`Failed to send expiry notice for lease ${lease.luid}:`, error);
          }
        }
      }

      // Grace period notifications: notify leases that are past end date but within grace window
      await this.processGracePeriodNotifications();

      this.log.info('Completed processExpiringLeases cron job');
    } catch (error) {
      this.log.error('Error in processExpiringLeases cron job:', error);
      throw error;
    }
  }

  /**
   * Send one-time notification to tenant and PM when a lease enters the grace period
   * (active lease past its end date, within GRACE_PERIOD_DAYS window)
   */
  private async processGracePeriodNotifications(): Promise<void> {
    const gracePeriodThreshold = 'grace_period_notice';

    try {
      const today = dayjs().startOf('day').toDate();
      const gracePeriodStart = dayjs()
        .subtract(LEASE_CONSTANTS.GRACE_PERIOD_DAYS, 'days')
        .startOf('day')
        .toDate();

      // Find ACTIVE leases where endDate is between (today - GRACE_PERIOD_DAYS) and today
      const leases = iterateInPages<ILeaseDocument>(
        this.leaseDAO,
        {
          status: LeaseStatus.ACTIVE,
          'duration.endDate': {
            $gte: gracePeriodStart,
            $lt: today,
          },
          deletedAt: null,
        },
        { populate: ['tenantInfo', 'propertyInfo', 'propertyUnitInfo'] }
      );

      for await (const lease of leases) {
        try {
          const alreadySent = await this.notificationService.hasLeaseExpiryNoticeBeenSent(
            lease._id,
            gracePeriodThreshold,
            NotificationTypeEnum.LEASE
          );

          if (alreadySent) {
            this.log.info(`Skipping lease ${lease.luid} - grace period notice already sent`);
            continue;
          }

          const endDate = dayjs(lease.duration.endDate);
          const daysPastEnd = dayjs().diff(endDate, 'day');
          const daysRemaining = Math.max(0, LEASE_CONSTANTS.GRACE_PERIOD_DAYS - daysPastEnd);
          const gracePeriodEndDate = endDate.add(LEASE_CONSTANTS.GRACE_PERIOD_DAYS, 'day');

          // Notify tenant
          await this.notificationService.createNotification(
            lease.cuid,
            NotificationTypeEnum.LEASE,
            {
              type: NotificationTypeEnum.LEASE,
              recipientType: RecipientTypeEnum.INDIVIDUAL,
              required: true,
              recipient: lease.tenantId.toString(),
              priority: NotificationPriorityEnum.HIGH,
              title: 'Lease Ended — Grace Period Active',
              message: `Your lease at ${lease.property.address} ended on ${endDate.format('MMM DD, YYYY')}. You have ${daysRemaining} day${daysRemaining !== 1 ? 's' : ''} remaining in your grace period (until ${gracePeriodEndDate.format('MMM DD, YYYY')}) before the lease is officially closed.`,
              metadata: {
                luid: lease.luid,
                leaseExpiryThreshold: gracePeriodThreshold,
                gracePeriodDaysRemaining: daysRemaining,
                gracePeriodEndDate: gracePeriodEndDate.toISOString(),
                endDate: lease.duration.endDate,
              },
              actionUrl: `${envVariables.FRONTEND.URL}/leases/${lease.cuid}/${lease.luid}`,
              cuid: lease.cuid,
            }
          );

          // Notify property manager
          const propertyInfo = (lease as any).propertyInfo;
          const propertyUnitInfo = (lease as any).propertyUnitInfo;
          let managedById = propertyUnitInfo?.managedBy || propertyInfo?.managedBy;

          if (!managedById) {
            const client = await this.clientDAO.findFirst(
              { cuid: lease.cuid },
              { populate: ['accountAdmin'] }
            );
            managedById = client?.accountAdmin;
          }

          if (managedById) {
            const propertyManagerId =
              typeof managedById === 'object'
                ? managedById._id?.toString() || managedById.toString()
                : managedById.toString();

            await this.notificationService.createNotification(
              lease.cuid,
              NotificationTypeEnum.LEASE,
              {
                type: NotificationTypeEnum.LEASE,
                recipientType: RecipientTypeEnum.INDIVIDUAL,
                recipient: propertyManagerId,
                priority: NotificationPriorityEnum.MEDIUM,
                title: 'Lease in Grace Period',
                message: `Tenant ${lease.tenantInfo?.fullname} lease (${lease.leaseNumber}) ended on ${endDate.format('MMM DD, YYYY')} and has ${daysRemaining} day${daysRemaining !== 1 ? 's' : ''} remaining in the grace period (until ${gracePeriodEndDate.format('MMM DD, YYYY')}).`,
                metadata: {
                  luid: lease.luid,
                  leaseExpiryThreshold: gracePeriodThreshold,
                  gracePeriodDaysRemaining: daysRemaining,
                  gracePeriodEndDate: gracePeriodEndDate.toISOString(),
                  tenantName: lease.tenantInfo?.fullname,
                },
                actionUrl: `${envVariables.FRONTEND.URL}/leases/${lease.cuid}/${lease.luid}/`,
                cuid: lease.cuid,
              }
            );
          }

          this.log.info(
            `Sent grace period notice for lease ${lease.luid} (${daysRemaining} days remaining)`
          );
        } catch (error) {
          this.log.error(`Failed to send grace period notice for lease ${lease.luid}:`, error);
        }
      }
    } catch (error) {
      this.log.error('Error processing grace period notifications:', error);
    }
  }

  /**
   * Notify tenant and property manager about lease expiry (email + in-app)
   */
  private async notifyLeaseExpiry(
    lease: ILeaseDocument,
    daysRemaining: number,
    leaseExpiryThreshold: string
  ): Promise<void> {
    const emailData = await this.buildEmailData(lease, daysRemaining, leaseExpiryThreshold);

    try {
      const emailQueue = this.queueFactory.getQueue('emailQueue');
      emailQueue.addJobToQueue(JOB_NAME.LEASE_ENDING_SOON_JOB, {
        emailType: MailType.LEASE_ENDING_SOON,
        subject: lease.renewalOptions?.autoRenew
          ? `Your Lease is Auto-Renewing in ${daysRemaining} Days`
          : `Lease Expiring in ${daysRemaining} Days`,
        to: lease.tenantInfo?.email,
        data: emailData,
        client: {
          cuid: lease.cuid,
        },
      });
    } catch (error) {
      this.log.error(`Failed to queue expiry email to tenant for lease ${lease.luid}:`, error);
    }

    // Create in-app notification for tenant
    try {
      await this.notificationService.createNotification(lease.cuid, NotificationTypeEnum.LEASE, {
        type: NotificationTypeEnum.LEASE,
        recipientType: RecipientTypeEnum.INDIVIDUAL,
        required: true,
        recipient: lease.tenantId.toString(),
        priority:
          daysRemaining <= 7 ? NotificationPriorityEnum.HIGH : NotificationPriorityEnum.MEDIUM,
        title: lease.renewalOptions?.autoRenew
          ? `Lease Auto-Renewing in ${daysRemaining} Days`
          : `Lease Expiring in ${daysRemaining} Days`,
        message: lease.renewalOptions?.autoRenew
          ? `Your lease at ${lease.property.address} will automatically renew on ${dayjs(lease.duration.endDate).format('MMM DD, YYYY')}`
          : `Your lease at ${lease.property.address} expires on ${dayjs(lease.duration.endDate).format('MMM DD, YYYY')}. Please contact us to discuss renewal or move-out.`,
        metadata: {
          leaseId: lease._id,
          leaseExpiryThreshold,
          daysThreshold: daysRemaining,
          isAutoRenewing: lease.renewalOptions?.autoRenew || false,
          endDate: lease.duration.endDate,
        },
        actionUrl: `${envVariables.FRONTEND.URL}/leases/${lease.cuid}/${lease.luid}`,
        cuid: lease.cuid,
      });
    } catch (error) {
      this.log.error(
        `Failed to create in-app notification for tenant for lease ${lease.luid}:`,
        error
      );
    }

    // Notify property manager
    try {
      const propertyInfo = (lease as any).propertyInfo;
      const propertyUnitInfo = (lease as any).propertyUnitInfo;
      let managedById = propertyUnitInfo?.managedBy || propertyInfo?.managedBy;

      if (!managedById) {
        const client = await this.clientDAO.findFirst(
          { cuid: lease.cuid },
          { populate: ['accountAdmin'] }
        );
        managedById = client?.accountAdmin;
      }

      if (managedById) {
        const propertyManagerId =
          typeof managedById === 'object'
            ? managedById._id?.toString() || managedById.toString()
            : managedById.toString();

        await this.notificationService.createNotification(lease.cuid, NotificationTypeEnum.LEASE, {
          type: NotificationTypeEnum.LEASE,
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient: propertyManagerId,
          priority:
            daysRemaining <= 7 ? NotificationPriorityEnum.MEDIUM : NotificationPriorityEnum.LOW,
          title: 'Lease Expiring Soon',
          message: `Tenant ${lease.tenantInfo?.fullname} lease (${lease.leaseNumber}) expires in ${daysRemaining} days`,
          metadata: {
            leaseId: lease._id,
            leaseExpiryThreshold,
            daysThreshold: daysRemaining,
            tenantName: lease.tenantInfo?.fullname,
          },
          actionUrl: `${envVariables.FRONTEND.URL}/leases/${lease.cuid}/${lease.luid}/`,
          cuid: lease.cuid,
        });
      }
    } catch (error) {
      this.log.error(`Failed to notify property manager for lease ${lease.luid}:`, error);
    }
  }

  /**
   * Build email template data for lease expiry notification
   */
  /**
   * Whether a property's country is the US. Used to gate the fair-housing notice
   * in tenant emails (US Fair Housing Act concept) to US properties only.
   */
  private isUSProperty(country?: string | null): boolean {
    if (!country) return false;
    return ['UNITED STATES', 'USA', 'US'].includes(String(country).trim().toUpperCase());
  }

  private async buildEmailData(
    lease: ILeaseDocument,
    daysRemaining: number,
    leaseExpiryThreshold?: string
  ): Promise<Record<string, any>> {
    const noticePeriod = lease.renewalOptions?.noticePeriodDays || 30;
    const noticeDeadline = dayjs(lease.duration.endDate).subtract(noticePeriod, 'days').toDate();
    const responseDeadline = dayjs().add(14, 'days').toDate();
    const property = await this.propertyDAO.findFirst(
      { _id: new Types.ObjectId(lease.property.id) },
      { projection: 'address.country managedBy' }
    );
    const isUSProperty = this.isUSProperty(property?.address?.country);

    // The lease keeps only the unit's id; its number and manager come from the unit
    const unit = lease.property.unitId
      ? await this.propertyUnitDAO.findFirst(
          { _id: new Types.ObjectId(lease.property.unitId) },
          { select: 'unitNumber managedBy' }
        )
      : null;

    if (lease.property.unitId ? !unit : !property) {
      this.log.warn('Property not found when building email data', {
        propertyId: lease.property.unitId ?? lease.property.id,
      });
      return {
        message: `Unable to build email data: ${lease.property.unitId ? 'Property Unit' : 'Property'} not found`,
        success: false,
        data: null,
      };
    }

    const managerId = unit ? unit.managedBy : property?.managedBy;
    const propertyManager: IUserBasicInfo | null = managerId
      ? await this.profileDAO.getUserBasicInfo(managerId.toString(), lease.cuid)
      : null;

    return {
      tenantName: lease.tenantInfo?.fullname || 'Tenant',
      propertyAddress: lease.property.address,
      leaseNumber: lease.leaseNumber,
      unitNumber: unit?.unitNumber || '',
      endDate: lease.duration.endDate,
      daysRemaining,
      isUSProperty,

      // Expiry threshold info (e.g., '30_day_notice', '14_day_notice', '7_day_notice')
      leaseExpiryThreshold,

      // Auto-renewal info
      isAutoRenewing: lease.renewalOptions?.autoRenew || false,
      renewalTermMonths: lease.renewalOptions?.renewalTermMonths || 12,

      // Actions & deadlines
      noticePeriod,
      noticeDeadline,
      responseDeadline,

      // Property manager info
      propertyManagerName: propertyManager?.fullName || 'Property Manager',
      propertyManagerEmail: propertyManager?.email || envVariables.EMAIL.APP_EMAIL_ADDRESS,
      propertyManagerPhone: propertyManager?.phone || '',

      // URLs
      renewalUrl: `${envVariables.FRONTEND.URL}/leases/${lease.luid}/lease_renewal_confirmation`,

      // Optional
      monthToMonthAvailable: false,
      monthToMonthTerms: null,
      renewalTerms: lease.renewalOptions?.autoRenew
        ? `Your lease will automatically renew for ${lease.renewalOptions.renewalTermMonths || 12} months at the current rate.`
        : null,
      officeHours: 'Monday-Friday, 9am-5pm',
    };
  }

  /**
   * Define cron jobs for lease service
   */
  getCronJobs(): ICronJob[] {
    return [
      ...this.leaseRenewalService.getCronJobs(this.sendLeaseForSignature.bind(this)),
      {
        name: 'process-expiring-leases',
        schedule: '30 2 * * *', // Daily at 2:30 AM UTC — notifications arrive in morning
        handler: this.processExpiringLeases.bind(this),
        enabled: true,
        service: 'LeaseService',
        description: 'Process expiring leases and send notifications at 30/14/7 day thresholds',
        timeout: 600000, // 10 minutes
      },
      {
        name: 'mark-expired-leases',
        schedule: '0 1 * * *', // Daily at 1 AM UTC
        handler: this.markExpiredLeases.bind(this),
        enabled: true,
        service: 'LeaseService',
        description: 'Mark leases as expired 7+ days past end date with smart renewal handling',
        timeout: 300000,
      },
    ];
  }

  /**
   * Alias for processExpiringLeases (backward compatibility)
   */
  async sendExpiryNotices(): Promise<void> {
    return this.processExpiringLeases();
  }

  /**
   * Delegation methods for LeaseRenewalService
   */
  async getRenewalFormData(cxt: IRequestContext, luid: string): Promise<ISuccessReturnData<any>> {
    return this.leaseRenewalService.getRenewalFormData(cxt, luid);
  }

  async createDraftLeaseRenewal(
    cuid: string,
    luid: string,
    renewalData: ILeaseRenewalData,
    ctx: IRequestContext | null = null
  ): IPromiseReturnedData<ILeaseDocument> {
    return this.leaseRenewalService.createDraftLeaseRenewal(
      cuid,
      luid,
      renewalData,
      ctx,
      this.validateLeaseData.bind(this)
    );
  }

  async processAutoRenewals(): Promise<void> {
    return this.leaseRenewalService.processAutoRenewals();
  }

  async autoSendRenewalsForSignature(): Promise<void> {
    return this.leaseRenewalService.autoSendRenewalsForSignature(
      this.sendLeaseForSignature.bind(this)
    );
  }

  async renewLease(
    cuid: string,
    luid: string,
    renewalData: ILeaseRenewalRequestData,
    ctx: IRequestContext
  ): IPromiseReturnedData<ILeaseDocument> {
    const { property, tenantInfo, ...renewalTerms } = renewalData;
    const managedBy = await this.resolveRenewalManager(cuid, luid, property, tenantInfo);

    return this.leaseRenewalService.renewLease(
      cuid,
      luid,
      { ...renewalTerms, ...(managedBy && { property: { managedBy } }) },
      ctx,
      this.validateLeaseData.bind(this)
    );
  }

  /**
   * A renewal copies the lease's property, unit and tenant, so the request's pid, puid and tenant
   * uid (when sent) must name the lease being renewed. Resolves the manager's uid (if sent) to the
   * ObjectId the renewal stores — the only reference a renewal may change.
   */
  private async resolveRenewalManager(
    cuid: string,
    luid: string,
    requestedProperty?: ILeaseRenewalRequestData['property'],
    tenantInfo?: ILeaseRenewalRequestData['tenantInfo']
  ): Promise<Types.ObjectId | undefined> {
    const hasPropertyRefs =
      !!requestedProperty?.pid || !!requestedProperty?.puid || !!requestedProperty?.managedBy;
    if (!hasPropertyRefs && !tenantInfo?.uid) return undefined;

    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    const resolved = hasPropertyRefs
      ? await this.resolveLeasePropertyUpdate(cuid, lease, requestedProperty!)
      : {};
    const isOtherProperty = !!resolved.id && String(resolved.id) !== String(lease.property.id);
    const isOtherUnit =
      !!resolved.unitId && String(resolved.unitId) !== String(lease.property.unitId);
    if (isOtherProperty || isOtherUnit) {
      throw new BadRequestError({ message: LEASE_RENEWAL_REFS_MISMATCH_MESSAGE });
    }

    if (tenantInfo?.uid) {
      const uidsByUserId = await getUidsByUserId(this.userDAO, [lease.tenantId]);
      if (uidsByUserId.get(String(lease.tenantId)) !== tenantInfo.uid) {
        throw new BadRequestError({ message: LEASE_RENEWAL_REFS_MISMATCH_MESSAGE });
      }
    }

    return resolved.managedBy as Types.ObjectId | undefined;
  }

  /**
   * Checks if an upcoming lease exists on the same property/unit within a given window.
   * Scoped by cuid for tenant isolation. Returns only existence (no full document).
   */
  async hasUpcomingLease(
    cuid: string,
    propertyId: string | Types.ObjectId,
    unitId: string | Types.ObjectId | null | undefined,
    afterDate: Date,
    opts?: { excludeLeaseId?: string | Types.ObjectId; windowDays?: number }
  ): Promise<boolean> {
    const windowDays = opts?.windowDays ?? 7;
    const query: Record<string, any> = {
      cuid,
      ...(unitId ? { 'property.unitId': unitId } : { 'property.id': propertyId }),
      'duration.startDate': {
        $gte: afterDate,
        $lte: dayjs(afterDate).add(windowDays, 'days').toDate(),
      },
      status: { $nin: [LeaseStatus.CANCELLED, LeaseStatus.EXPIRED, LeaseStatus.COMPLETED] },
      deletedAt: null,
    };
    if (opts?.excludeLeaseId) {
      query._id = { $ne: opts.excludeLeaseId };
    }
    const match = await this.leaseDAO.findFirst(query, { select: '_id' });
    return !!match;
  }

  /**
   * Given a list of expiring leases, returns the Set of lease _id strings
   * that have an upcoming lease on the same unit/property within 7 days.
   * Single batch query — no N+1.
   */
  private async findLeasesWithUpcomingConflicts(leases: ILeaseDocument[]): Promise<Set<string>> {
    if (leases.length === 0) return new Set();

    const orConditions = leases.map((lease) => ({
      cuid: lease.cuid,
      ...(lease.property?.unitId
        ? { 'property.unitId': lease.property.unitId }
        : { 'property.id': lease.property.id }),
      'duration.startDate': {
        $gte: lease.duration.endDate,
        $lte: dayjs(lease.duration.endDate).add(7, 'days').toDate(),
      },
    }));

    const { items: upcomingLeases } = await this.leaseDAO.list(
      {
        $or: orConditions,
        _id: { $nin: leases.map((l) => l._id) },
        status: { $nin: [LeaseStatus.CANCELLED, LeaseStatus.EXPIRED, LeaseStatus.COMPLETED] },
        deletedAt: null,
      },
      { projection: 'property.unitId property.id cuid' }
    );

    const conflictIds = new Set<string>();
    for (const upcoming of upcomingLeases) {
      for (const expiring of leases) {
        const sameUnit =
          expiring.property?.unitId &&
          upcoming.property?.unitId?.toString() === expiring.property.unitId.toString();
        const sameProperty =
          !expiring.property?.unitId &&
          upcoming.property?.id?.toString() === expiring.property?.id?.toString();
        if (upcoming.cuid === expiring.cuid && (sameUnit || sameProperty)) {
          conflictIds.add(expiring._id.toString());
        }
      }
    }
    return conflictIds;
  }

  /**
   * Invalidates all caches affected by a lease status change:
   * - Lease detail + list caches (so API returns fresh data)
   * - Tenant's auth cache (so currentUser.tenantInfo.activeLease reflects new status)
   * - Tenant's user detail cache
   */
  private async invalidateLeaseStatusCaches(lease: any): Promise<void> {
    try {
      await this.leaseCache.invalidateLease(lease.cuid, lease.luid);
      await this.leaseCache.invalidateLeaseLists(lease.cuid);

      const tenantId = lease.tenantId?.toString();
      if (tenantId) {
        await this.authCache?.invalidateCurrentUser(tenantId, lease.cuid);

        const tenantUser = await this.userDAO.findFirst({ _id: tenantId });
        if (tenantUser?.uid) {
          await this.userCache.invalidateUserDetail(lease.cuid, tenantUser.uid);
        }
      }
    } catch (error: any) {
      this.log.warn(
        { error: error.message, luid: lease.luid },
        'Failed to invalidate lease caches'
      );
    }
  }

  private async sendLeaseExpiredEmail(lease: any): Promise<void> {
    try {
      const tenantProfile = await this.profileDAO.findFirst(
        { user: lease.tenantId },
        { populate: 'user' }
      );
      if (!tenantProfile?.user) {
        this.log.warn('Tenant profile not found for expiry email', { luid: lease.luid });
        return;
      }

      const tenantUser =
        typeof tenantProfile.user === 'object' ? (tenantProfile.user as any) : null;
      if (!tenantUser?.email) {
        this.log.warn('Tenant email not found for expiry email', { luid: lease.luid });
        return;
      }

      const tenantName =
        `${tenantProfile.personalInfo?.firstName || ''} ${tenantProfile.personalInfo?.lastName || ''}`.trim() ||
        'Tenant';
      const property = lease.property as any;
      const propertyAddress =
        (typeof property?.address === 'string'
          ? property?.address
          : property?.address?.fullAddress) || 'N/A';

      const leaseUrl = tenantUser.uid
        ? `${envVariables.FRONTEND.URL}/tenants/${lease.cuid}/${tenantUser.uid}/lease/${lease.luid}`
        : '';
      const pmPhone = lease.propertyInfo?.contactPhone || 'N/A';

      await this.mailerService.sendMail(
        {
          to: tenantUser.email,
          subject: 'Your Lease Has Expired',
          data: {
            tenantName,
            leaseNumber: lease.leaseNumber,
            propertyAddress,
            unitNumber: property?.unitId?.unitNumber || null,
            endDate: lease.duration.endDate.toISOString(),
            leaseUrl,
            propertyManagerEmail: envVariables.EMAIL.APP_EMAIL_ADDRESS,
            propertyManagerPhone: pmPhone,
            isUSProperty: this.isUSProperty(
              typeof property?.address === 'object'
                ? property?.address?.country
                : lease.propertyInfo?.address?.country
            ),
          },
        },
        MailType.LEASE_EXPIRED
      );

      this.log.info(`Lease expiry email sent to tenant ${tenantUser.email}`, { luid: lease.luid });
    } catch (error: any) {
      this.log.warn(
        { error: error.message, luid: lease.luid },
        'Failed to send lease expiry email'
      );
    }
  }

  async markExpiredLeases(): Promise<void> {
    this.log.info('Starting expired lease marking');

    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const gracePeriodDate = dayjs(today)
        .subtract(LEASE_CONSTANTS.GRACE_PERIOD_DAYS, 'days')
        .toDate();

      // Find active leases past the grace period (3+ days past end date)
      const leasePopulate = { populate: ['tenantInfo', 'propertyInfo', 'propertyUnitInfo'] };
      // Collected up front: processing changes lease status, which would shift later pages
      const expiredLeases: ILeaseDocument[] = [];
      for await (const lease of iterateInPages<ILeaseDocument>(
        this.leaseDAO,
        {
          status: LeaseStatus.ACTIVE,
          'duration.endDate': { $lt: gracePeriodDate },
          deletedAt: null,
        },
        leasePopulate
      )) {
        expiredLeases.push(lease);
      }

      // Smart grace period: also find leases within the grace window (0-3 days past)
      // that have an upcoming lease on the same unit — these skip the grace period
      const recentlyPastLeases: ILeaseDocument[] = [];
      for await (const lease of iterateInPages<ILeaseDocument>(
        this.leaseDAO,
        {
          status: LeaseStatus.ACTIVE,
          'duration.endDate': { $lt: today, $gte: gracePeriodDate },
          deletedAt: null,
        },
        leasePopulate
      )) {
        recentlyPastLeases.push(lease);
      }

      if (recentlyPastLeases.length > 0) {
        const conflictIds = await this.findLeasesWithUpcomingConflicts(recentlyPastLeases);
        for (const lease of recentlyPastLeases) {
          if (conflictIds.has(lease._id.toString())) {
            this.log.info(
              `Lease ${lease.luid} has upcoming lease on same unit — skipping grace period`
            );
            expiredLeases.push(lease);
          }
        }
      }

      this.log.info(`Found ${expiredLeases.length} leases to process (including grace skips)`);

      let completedCount = 0;
      let expiredCount = 0;
      let errorCount = 0;

      const systemBotId = await getSystemBotUserId();

      for (const lease of expiredLeases) {
        try {
          const daysPastExpiry = calcDaysElapsed(lease.duration.endDate, today);

          this.log.info(`Processing lease ${lease.luid} (${daysPastExpiry} days past end date)`);

          // Check for renewal
          const renewal = await this.leaseDAO.findFirst(
            {
              previousLeaseId: lease._id,
              deletedAt: null,
            },
            {
              sort: { createdAt: -1 },
            }
          );

          // Edge Case A: Hold expiry if tenant has pending renewal request
          if (lease.renewalRequest?.status === 'pending') {
            const holdUntil = lease.renewalRequest.holdUntil;

            if (!holdUntil || holdUntil > today) {
              // First encounter or still within hold window — skip and notify
              if (!holdUntil) {
                const holdDate = dayjs(today).add(48, 'hours').toDate();
                await this.leaseDAO.setRenewalHold(lease._id.toString(), holdDate);

                await this.notificationService.notifyLeaseLifecycleEvent({
                  eventType: 'renewal_hold_urgent',
                  lease: {
                    luid: lease.luid,
                    leaseNumber: lease.leaseNumber,
                    cuid: lease.cuid,
                    tenantId: lease.tenantId.toString(),
                    propertyAddress:
                      (typeof lease.property?.address === 'string'
                        ? lease.property?.address
                        : lease.property?.address?.fullAddress) || 'Property',
                    endDate: lease.duration.endDate,
                  },
                  recipients: {
                    propertyManager: lease.propertyInfo?.managedBy?.toString(),
                    createdBy: lease.createdBy?.toString(),
                    tenant: lease.tenantId.toString(),
                  },
                  metadata: {
                    renewalRequestTermMonths: lease.renewalRequest.requestedTermMonths,
                    holdExpiresAt: holdDate,
                    actionRequired: true,
                  },
                });
              }

              this.log.info(`Lease ${lease.luid} has pending renewal request — holding expiry`, {
                holdUntil: holdUntil || 'just set',
              });
              continue;
            }

            // Hold expired — auto-reject and proceed with normal expiry
            this.log.info(
              `Lease ${lease.luid} renewal hold expired — auto-rejecting and marking expired`
            );
            await this.leaseDAO.autoRejectRenewalRequest(lease._id.toString());

            await this.notificationService.notifyLeaseLifecycleEvent({
              eventType: 'renewal_auto_rejected',
              lease: {
                luid: lease.luid,
                leaseNumber: lease.leaseNumber,
                cuid: lease.cuid,
                tenantId: lease.tenantId.toString(),
                propertyAddress:
                  (typeof lease.property?.address === 'string'
                    ? lease.property?.address
                    : lease.property?.address?.fullAddress) || 'Property',
                endDate: lease.duration.endDate,
              },
              recipients: {
                propertyManager: lease.propertyInfo?.managedBy?.toString(),
                createdBy: lease.createdBy?.toString(),
                tenant: lease.tenantId.toString(),
              },
              metadata: {
                reason: 'Not reviewed before lease expiry deadline',
              },
            });
            // Fall through to normal case handling below
          }

          // CASE 1: Renewal is fully active
          if (renewal && renewal.status === 'active') {
            this.log.info(
              `Lease ${lease.luid} has active renewal ${renewal.luid} - marking completed`
            );

            await this.leaseDAO.updateById(lease._id.toString(), {
              status: 'completed',
              completedAt: today,
              ...(systemBotId && {
                $push: {
                  lastModifiedBy: {
                    action: 'completed',
                    userId: systemBotId,
                    name: 'System - Renewal Active',
                    date: today,
                  },
                },
              }),
            });

            await this.notificationService.notifyLeaseLifecycleEvent({
              eventType: 'completed',
              lease: {
                luid: lease.luid,
                leaseNumber: lease.leaseNumber,
                cuid: lease.cuid,
                tenantId: lease.tenantId.toString(),
                propertyAddress:
                  (typeof lease.property?.address === 'string'
                    ? lease.property?.address
                    : lease.property?.address?.fullAddress) || 'Property',
                endDate: lease.duration.endDate,
              },
              recipients: {
                tenant: true,
                propertyManager: lease.propertyInfo?.managedBy?.toString(),
                createdBy: lease.createdBy?.toString(),
              },
              metadata: {
                renewalId: renewal.luid,
                daysPastExpiry,
                seamlessTransition: true,
              },
            });

            await this.invalidateLeaseStatusCaches(lease);
            completedCount++;
          }
          // CASE 2: Renewal exists but NOT active
          else if (renewal && renewal.status !== 'active') {
            this.log.info(
              `Lease ${lease.luid} expired with renewal ${renewal.luid} in ${renewal.status} - marking expired`
            );

            await this.leaseDAO.updateById(lease._id.toString(), {
              status: 'expired',
              ...(systemBotId && {
                $push: {
                  lastModifiedBy: {
                    action: 'expired',
                    userId: systemBotId,
                    name: 'System - Renewal Not Completed',
                    date: today,
                  },
                },
              }),
            });

            // Release property unit
            if (lease.property?.unitId) {
              await this.propertyUnitDAO.updateById(lease.property.unitId.toString(), {
                status: PropertyUnitStatusEnum.AVAILABLE,
                currentTenant: null,
                currentLease: null,
              });
            }

            if (!lease.property?.unitId) {
              await this.propertyDAO.updateById(lease.property.id.toString(), {
                occupancyStatus: 'vacant',
              });
            }

            await this.notificationService.notifyLeaseLifecycleEvent({
              eventType: 'renewal_incomplete',
              lease: {
                luid: lease.luid,
                leaseNumber: lease.leaseNumber,
                cuid: lease.cuid,
                tenantId: lease.tenantId.toString(),
                propertyAddress:
                  (typeof lease.property?.address === 'string'
                    ? lease.property?.address
                    : lease.property?.address?.fullAddress) || 'Property',
                endDate: lease.duration.endDate,
              },
              recipients: {
                tenant: true,
                propertyManager: lease.propertyInfo?.managedBy?.toString(),
                createdBy: lease.createdBy?.toString(),
              },
              metadata: {
                renewalId: renewal.luid,
                renewalStatus: renewal.status,
                daysPastExpiry,
                actionRequired: true,
              },
            });

            await this.sendLeaseExpiredEmail(lease);
            await this.invalidateLeaseStatusCaches(lease);

            expiredCount++;

            // Emit LEASE_EXPIRED to trigger offboarding chain
            this.emitterService.emit(EventTypes.LEASE_EXPIRED, {
              leaseId: lease._id.toString(),
              luid: lease.luid,
              cuid: lease.cuid,
              tenantId: lease.tenantId.toString(),
              expiredAt: today,
              reason: 'expired',
            });
          }
          // CASE 3: No renewal exists
          else {
            this.log.info(`Lease ${lease.luid} expired with no renewal - marking expired`);

            await this.leaseDAO.updateById(lease._id.toString(), {
              status: 'expired',
              ...(systemBotId && {
                $push: {
                  lastModifiedBy: {
                    action: 'expired',
                    userId: systemBotId,
                    name: 'System - No Renewal',
                    date: today,
                  },
                },
              }),
            });

            // Release property unit
            if (lease.property?.unitId) {
              await this.propertyUnitDAO.updateById(lease.property.unitId.toString(), {
                status: PropertyUnitStatusEnum.AVAILABLE,
                currentTenant: null,
                currentLease: null,
              });
            }

            if (!lease.property?.unitId) {
              await this.propertyDAO.updateById(lease.property.id.toString(), {
                occupancyStatus: 'vacant',
              });
            }

            await this.notificationService.notifyLeaseLifecycleEvent({
              eventType: 'expired',
              lease: {
                luid: lease.luid,
                leaseNumber: lease.leaseNumber,
                cuid: lease.cuid,
                tenantId: lease.tenantId.toString(),
                propertyAddress:
                  (typeof lease.property?.address === 'string'
                    ? lease.property?.address
                    : lease.property?.address?.fullAddress) || 'Property',
                endDate: lease.duration.endDate,
              },
              recipients: {
                tenant: true,
                propertyManager: lease.propertyInfo?.managedBy?.toString(),
                createdBy: lease.createdBy?.toString(),
              },
              metadata: {
                daysPastExpiry,
                noRenewal: true,
              },
            });

            await this.sendLeaseExpiredEmail(lease);
            await this.invalidateLeaseStatusCaches(lease);

            expiredCount++;

            // Emit LEASE_EXPIRED to trigger offboarding chain
            this.emitterService.emit(EventTypes.LEASE_EXPIRED, {
              leaseId: lease._id.toString(),
              luid: lease.luid,
              cuid: lease.cuid,
              tenantId: lease.tenantId.toString(),
              expiredAt: today,
              reason: 'expired',
            });
          }
        } catch (error: any) {
          errorCount++;
          this.log.error(`Failed to process expired lease ${lease.luid}`, {
            error: error.message,
            stack: error.stack,
          });

          if (lease.createdBy) {
            await this.notificationService.notifySystemError({
              cuid: lease.cuid,
              recipientIds: [lease.createdBy.toString()],
              errorType: 'expired_lease_processing_failed',
              resourceType: 'lease',
              resourceIdentifier: lease.leaseNumber,
              errorMessage: error.message,
              metadata: {
                leaseId: lease.luid,
              },
            });
          }
        }
      }

      this.log.info('Expired lease marking completed', {
        total: expiredLeases.length,
        completed: completedCount,
        expired: expiredCount,
        errors: errorCount,
      });
    } catch (error: any) {
      this.log.error('Error in markExpiredLeases cron job', {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    }
  }

  /**
   * Cleanup event listeners
   */
  cleanupEventListeners(): void {
    this.leaseSignatureService.cleanupEventListeners();
    this.log.info('Lease service event listeners removed');
  }
}
