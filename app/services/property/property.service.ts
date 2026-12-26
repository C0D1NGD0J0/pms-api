import Logger from 'bunyan';
import { t } from '@shared/languages';
import sanitizeHtml from 'sanitize-html';
import { PropertyQueue } from '@queues/index';
import { PropertyCache } from '@caching/index';
import { QueueFactory } from '@services/queue';
import { type QueryFilter, Types } from 'mongoose';
import { GeoCoderService } from '@services/external';
import { allowsAnnualRent } from '@utils/marketRules';
import { ICurrentUser } from '@interfaces/user.interface';
import { NotificationService } from '@services/notification';
import { normalizeStateToCode } from '@utils/jurisdiction.utils';
import { getUserContact } from '@services/profile/profileHelpers';
import { EmployeeDepartment } from '@interfaces/profile.interface';
import { ICronProvider, ICronJob } from '@interfaces/cron.interface';
import { isWithinLimit, isUnlimited } from '@utils/planLimits.utils';
import { PermissionService } from '@services/permission/permission.service';
import { PropertyTypeManager } from '@services/property/PropertyTypeManager';
import { PaymentRecordStatus, LeaseStatus, EventTypes } from '@interfaces/index';
import ROLES, { ROLE_GROUPS, IUserRole } from '@shared/constants/roles.constants';
import { jurisdictionRulesConfig, IPropertyCompliance } from '@services/jurisdiction';
import { getImportFieldsResponse, isKnownImportField } from '@services/csv/propertyImportFields';
import {
  PropertyCsvProcessor,
  EventEmitterService,
  MediaUploadService,
  S3Service,
} from '@services/index';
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
  shouldAutoVerifyOnCreate,
  getPropertyLeasingBlock,
  PropertyLeasingBlock,
  AUTO_VERIFIED_NOTE,
} from '@utils/propertyLeasing';
import {
  ExtractedMediaFile,
  ISuccessReturnData,
  IPaginationQuery,
  IRequestContext,
  ResourceContext,
  IPaginateResult,
  UploadResult,
} from '@interfaces/utils.interface';
import {
  MaintenanceRequestDAO,
  PropertyUnitDAO,
  SubscriptionDAO,
  InspectionDAO,
  PropertyDAO,
  ProfileDAO,
  PaymentDAO,
  ClientDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';
import {
  PropertyApprovalStatusEnum,
  VerificationStatusEnum,
  IAssignableUsersFilter,
  IPropertyWithUnitInfo,
  IPropertyFilterQuery,
  IPropertyDocument,
  IPendingChanges,
  IAssignableUser,
  NewPropertyType,
  OwnershipType,
} from '@interfaces/property.interface';
import {
  PROPERTY_CREATION_ALLOWED_DEPARTMENTS,
  PROPERTY_APPROVAL_ROLES,
  createSafeMongoUpdate,
  convertUserRoleToEnum,
  PROPERTY_STAFF_ROLES,
  MAX_ASSIGNED_STAFF,
  getRequestDuration,
  calcOccupancyRate,
  generateShortUID,
  calcTotalPages,
  iterateInPages,
  createLogger,
  escapeRegExp,
  MoneyUtils,
  megabytes,
  calcSkip,
} from '@utils/index';

import { PropertyStatsService } from './propertyStats.service';
import { PropertyApprovalService } from './propertyApproval.service';
import { PropertyValidationService } from './propertyValidation.service';
import { PropertyVerificationService } from './propertyVerification.service';
import { subscriptionPlanConfig } from '../subscription/subscription_plans.config';
import {
  resolveNewPropertyAddress,
  assertAddressAvailable,
  mergeUpdateOperations,
  buildAddressUpdate,
  isAddressMove,
} from './propertyAddress';
import {
  validatePropertyLeaseImmutableFields,
  generatePendingChangesPreview,
  validateOccupancyStatusChange,
  getAccessiblePropertyFilter,
  cleanUpRemovedPropertyMedia,
  buildOwnershipHistoryEntry,
  filterPropertyByDepartment,
  splitStaffPropertyChanges,
  mergePendingFieldChanges,
  resolveConnectedUserIds,
  resolveConnectedUserId,
  withoutPendingUploads,
  isFinancialRestricted,
  canViewInspections,
  canViewMaintenance,
  pendingMediaItems,
  getUidsByUserId,
  getUserIdsByUid,
} from './propertyHelpers';

// Days before expiry at which an "authorization expiring" reminder goes out
const AUTHORIZATION_REMINDER_DAYS = [1, 7, 14, 30];

interface IConstructor {
  propertyVerificationService: PropertyVerificationService;
  propertyApprovalService: PropertyApprovalService;
  maintenanceRequestDAO: MaintenanceRequestDAO;
  propertyCsvProcessor: PropertyCsvProcessor;
  propertyStatsService: PropertyStatsService;
  notificationService: NotificationService;
  mediaUploadService: MediaUploadService;
  permissionService: PermissionService;
  emitterService: EventEmitterService;
  geoCoderService: GeoCoderService;
  propertyUnitDAO: PropertyUnitDAO;
  subscriptionDAO: SubscriptionDAO;
  inspectionDAO: InspectionDAO;
  propertyCache: PropertyCache;
  queueFactory: QueueFactory;
  propertyDAO: PropertyDAO;
  profileDAO: ProfileDAO;
  paymentDAO: PaymentDAO;
  clientDAO: ClientDAO;
  s3Service: S3Service;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

export class PropertyService implements ICronProvider {
  private readonly log: Logger;
  private readonly queueFactory: QueueFactory;
  private readonly clientDAO: ClientDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly propertyCache: PropertyCache;
  private readonly geoCoderService: GeoCoderService;
  private readonly emitterService: EventEmitterService;
  private readonly propertyCsvProcessor: PropertyCsvProcessor;
  private readonly mediaUploadService: MediaUploadService;
  private readonly propertyApprovalService: PropertyApprovalService;
  private readonly propertyVerificationService: PropertyVerificationService;
  private readonly propertyStatsService: PropertyStatsService;
  private readonly userDAO: UserDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly inspectionDAO: InspectionDAO;
  private readonly maintenanceRequestDAO: MaintenanceRequestDAO;
  private readonly notificationService: NotificationService;
  private readonly permissionService: PermissionService;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly paymentDAO: PaymentDAO;
  private readonly s3Service: S3Service;

  constructor({
    clientDAO,
    profileDAO,
    propertyDAO,
    propertyUnitDAO,
    queueFactory,
    propertyCache,
    emitterService,
    geoCoderService,
    propertyCsvProcessor,
    mediaUploadService,
    propertyApprovalService,
    propertyVerificationService,
    propertyStatsService,
    userDAO,
    leaseDAO,
    inspectionDAO,
    maintenanceRequestDAO,
    notificationService,
    permissionService,
    subscriptionDAO,
    paymentDAO,
    s3Service,
  }: IConstructor) {
    this.clientDAO = clientDAO;
    this.profileDAO = profileDAO;
    this.propertyDAO = propertyDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.queueFactory = queueFactory;
    this.propertyCache = propertyCache;
    this.emitterService = emitterService;
    this.geoCoderService = geoCoderService;
    this.log = createLogger('PropertyService');
    this.propertyCsvProcessor = propertyCsvProcessor;
    this.mediaUploadService = mediaUploadService;
    this.propertyApprovalService = propertyApprovalService;
    this.propertyVerificationService = propertyVerificationService;
    this.propertyStatsService = propertyStatsService;
    this.userDAO = userDAO;
    this.leaseDAO = leaseDAO;
    this.inspectionDAO = inspectionDAO;
    this.maintenanceRequestDAO = maintenanceRequestDAO;
    this.notificationService = notificationService;
    this.permissionService = permissionService;
    this.subscriptionDAO = subscriptionDAO;
    this.paymentDAO = paymentDAO;
    this.s3Service = s3Service;
  }

  private readonly onUnitChanged = this.handleUnitChanged.bind(this);
  private readonly onUnitBatchChanged = this.handleUnitBatchChanged.bind(this);
  private readonly onLeaseActivated = this.handleLeaseActivated.bind(this);
  private readonly onLeaseTerminated = this.handleLeaseTerminated.bind(this);
  private readonly onInspectionChanged = this.handleInspectionChanged.bind(this);

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.UNIT_CREATED, this.onUnitChanged);
    this.emitterService.on(EventTypes.UNIT_UPDATED, this.onUnitChanged);
    this.emitterService.on(EventTypes.UNIT_ARCHIVED, this.onUnitChanged);
    this.emitterService.on(EventTypes.UNIT_UNARCHIVED, this.onUnitChanged);
    this.emitterService.on(EventTypes.UNIT_STATUS_CHANGED, this.onUnitChanged);
    this.emitterService.on(EventTypes.UNIT_BATCH_CREATED, this.onUnitBatchChanged);
    this.emitterService.on(EventTypes.LEASE_ESIGNATURE_COMPLETED, this.onLeaseActivated);
    this.emitterService.on(EventTypes.LEASE_TERMINATED, this.onLeaseTerminated);
    this.emitterService.on(EventTypes.INSPECTION_SCHEDULED, this.onInspectionChanged);
    this.emitterService.on(EventTypes.INSPECTION_SUBMITTED, this.onInspectionChanged);
    this.emitterService.on(EventTypes.INSPECTION_APPROVED, this.onInspectionChanged);
    this.emitterService.on(EventTypes.INSPECTION_REJECTED, this.onInspectionChanged);
    this.emitterService.on(EventTypes.INSPECTION_DISPUTED, this.onInspectionChanged);
    this.emitterService.on(EventTypes.INSPECTION_CANCELLED, this.onInspectionChanged);

    this.log.info(t('property.logging.eventListenersInitialized'));
  }

  private async handleLeaseActivated(payload: any): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const { leaseId, propertyId, propertyUnitId } = payload;

      if (propertyUnitId) {
        this.log.info(
          {
            leaseId,
            propertyId,
          },
          'Lease has propertyUnitId - skipping direct property update'
        );
        return {
          success: false,
          message: 'Lease has propertyUnitId - skipping direct property update',
          data: null,
        };
      }

      let property = await this.propertyDAO.findById(propertyId);
      if (!property) {
        return {
          success: false,
          message: t('common.errors.notFound', { resource: 'Property' }),
          data: null,
        };
      }

      if (property.occupancyStatus === 'occupied') {
        return {
          success: false,
          message: t('property.errors.alreadyOccupied'),
          data: null,
        };
      }

      property = await this.propertyDAO.update(
        { _id: propertyId },
        {
          occupancyStatus: 'occupied',
          updatedAt: new Date(),
        }
      );

      // Invalidate property detail cache (includes lease/payment/etc data)
      if (property?.pid && property?.cuid) {
        await this.propertyCache.invalidatePropertyDetail(property.cuid, property.pid);
      }

      return {
        success: true,
        data: property,
        message: 'Property marked as occupied',
      };
    } catch (error) {
      this.log.error(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
          payload,
        },
        'Error handling lease activation for property'
      );
      return { success: false, message: 'Error handling lease activation', data: null };
    }
  }

  private async handleLeaseTerminated(payload: any): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const { leaseId, propertyId, propertyUnitId } = payload;

      // Skip if this is a unit-level lease (unit service handles it)
      if (propertyUnitId) {
        this.log.info(
          {
            leaseId,
            propertyId,
          },
          'Lease has propertyUnitId - skipping direct property update'
        );
        return {
          success: false,
          message: 'Lease has propertyUnitId - skipping direct property update',
          data: null,
        };
      }

      // This is a property-level lease termination
      let property = await this.propertyDAO.findById(propertyId);
      if (!property) {
        return {
          success: false,
          message: t('common.errors.notFound', { resource: 'Property' }),
          data: null,
        };
      }

      // Update property to vacant since property-level lease ended
      property = await this.propertyDAO.update(
        { _id: propertyId },
        {
          occupancyStatus: 'vacant',
          updatedAt: new Date(),
        }
      );

      // Invalidate property detail cache (includes lease/payment/etc data)
      if (property?.pid && property?.cuid) {
        await this.propertyCache.invalidatePropertyDetail(property.cuid, property.pid);
      }

      return {
        success: true,
        data: property,
        message: 'Property marked as vacant after lease termination',
      };
    } catch (error) {
      this.log.error(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
          payload,
        },
        'Error handling lease termination for property'
      );
      return { success: false, message: 'Error handling lease termination', data: null };
    }
  }

  /**
   * Invalidate property detail cache when an inspection changes state.
   * Inspection payloads carry cuid but not always propertyId/pid, so we
   * invalidate all detail variants for the client. With a 5-min TTL this
   * is a lightweight operation.
   */
  private async handleInspectionChanged(payload: { cuid: string }): Promise<void> {
    try {
      if (!payload.cuid) return;
      await this.propertyCache.invalidateAllPropertyDetails(payload.cuid);
    } catch (error) {
      this.log.error(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
        },
        'Error invalidating property detail cache on inspection change'
      );
    }
  }

  async addProperty(
    cxt: IRequestContext,
    propertyData: NewPropertyType,
    newFiles?: ExtractedMediaFile[]
  ): Promise<ISuccessReturnData> {
    const {
      params: { cuid },
    } = cxt.request;
    const currentuser = cxt.currentuser!;
    const start = process.hrtime.bigint();

    if (!cuid) {
      throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error({ cuid }, 'Client not found');
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const userRole = currentuser.client.role;
    const userRoleEnum = convertUserRoleToEnum(userRole);
    if (
      !PROPERTY_STAFF_ROLES.includes(userRoleEnum) &&
      !PROPERTY_APPROVAL_ROLES.includes(userRoleEnum)
    ) {
      throw new ForbiddenError({ message: t('common.errors.insufficientPermissions') });
    }

    const cleanPropertyData = { ...propertyData };

    // Derive top-level fullAddress from address.fullAddress when not explicitly set
    // (FormData submissions nest it under address, JSON may send it at top level)
    if (!cleanPropertyData.fullAddress && cleanPropertyData.address?.fullAddress) {
      cleanPropertyData.fullAddress = cleanPropertyData.address.fullAddress;
    }

    // Strip unit-level fields that don't apply at property level for this type
    // (FormData serializes all fields including zero-value defaults)
    if (cleanPropertyData.propertyType && cleanPropertyData.specifications) {
      if (!PropertyTypeManager.allowsBedroomsAtPropertyLevel(cleanPropertyData.propertyType)) {
        delete cleanPropertyData.specifications.bedrooms;
      }
      if (!PropertyTypeManager.allowsBathroomsAtPropertyLevel(cleanPropertyData.propertyType)) {
        delete cleanPropertyData.specifications.bathrooms;
      }
    }

    if (cleanPropertyData.documents) {
      cleanPropertyData.documents = withoutPendingUploads(cleanPropertyData.documents);
    }
    if (cleanPropertyData.images) {
      cleanPropertyData.images = withoutPendingUploads(cleanPropertyData.images);
    }

    // Every property is priced in the account's currency (set from the signup country). Set
    // before validation, whose money limits are scaled to the currency.
    cleanPropertyData.fees = {
      ...(cleanPropertyData.fees ?? {}),
      currency: (client.settings?.defaultCurrency || 'USD') as any,
    } as any;

    const validationResult = PropertyValidationService.validateProperty(cleanPropertyData);
    if (!validationResult.valid) {
      this.log.error(
        {
          cuid,
          url: cxt.request.url,
          userId: currentuser.sub,
          requestId: cxt.requestId,
          errors: validationResult.errors,
          propertyType: cleanPropertyData.propertyType,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property validation failed'
      );

      const errorInfo: { [key: string]: string[] } = {};
      validationResult.errors.forEach((error) => {
        if (!errorInfo[error.field]) {
          errorInfo[error.field] = [];
        }
        errorInfo[error.field].push(error.message);
      });

      throw new ValidationRequestError({
        message: t('common.errors.validationFailed'),
        errorInfo,
      });
    }

    const fullAddress = cleanPropertyData.address.fullAddress;
    if (fullAddress) {
      await assertAddressAvailable(this.propertyDAO, fullAddress, cuid);

      // Fills in parts the form left out and places the property for nearby/vendor lookups
      const { address, computedLocation } = await resolveNewPropertyAddress(
        this.geoCoderService,
        cleanPropertyData.address as any,
        this.log
      );
      cleanPropertyData.address = address;
      if (computedLocation) cleanPropertyData.computedLocation = computedLocation as any;
    }

    this.propertyTypeValidation(cleanPropertyData);

    // Fee limits above are in major units (dollars), so convert to cents only after validating
    if (cleanPropertyData.fees) {
      cleanPropertyData.fees = MoneyUtils.parseMoneyInput(cleanPropertyData.fees);
    }

    let approvalStatus: PropertyApprovalStatusEnum;
    let approvalDetails: any[];
    let message: string;

    if (PROPERTY_APPROVAL_ROLES.includes(userRoleEnum)) {
      // Admin or Manager - auto-approve
      approvalStatus = PropertyApprovalStatusEnum.APPROVED;
      approvalDetails = [
        {
          action: 'approved',
          timestamp: new Date(),
          actor: new Types.ObjectId(currentuser.sub),
        },
      ];
      message = t('common.success.created', { resource: 'Property' });
      this.log.info(
        {
          userId: currentuser.sub,
          role: userRole,
        },
        'Property auto-approved for admin/manager'
      );
    } else if (PROPERTY_STAFF_ROLES.includes(userRoleEnum)) {
      // Staff - check department and require approval
      const userProfile = await this.profileDAO.getProfileByUserId(currentuser.sub);
      const userDepartment = userProfile?.employeeInfo?.department;

      if (
        !userDepartment ||
        !PROPERTY_CREATION_ALLOWED_DEPARTMENTS.includes(userDepartment as any)
      ) {
        throw new ForbiddenError({ message: t('property.errors.departmentNotAllowed') });
      }

      approvalStatus = PropertyApprovalStatusEnum.PENDING;
      approvalDetails = [
        {
          action: 'created',
          actor: new Types.ObjectId(currentuser.sub),
          timestamp: new Date(),
        },
      ];
      message = 'Property submitted for approval';
      this.log.info(
        {
          userId: currentuser.sub,
          department: userDepartment,
        },
        'Property pending approval for staff'
      );
    } else {
      throw new ForbiddenError({ message: t('common.errors.insufficientPermissions') });
    }

    cleanPropertyData.createdBy = new Types.ObjectId(currentuser.sub);

    // managedBy and assignedStaff arrive as user uids; they are stored as User ObjectIds
    if (cleanPropertyData.managedBy) {
      cleanPropertyData.managedBy = await this.resolvePropertyManagerId(
        cuid,
        String(cleanPropertyData.managedBy)
      );
    } else if (PROPERTY_APPROVAL_ROLES.includes(userRoleEnum)) {
      // admin/manager can manage their own properties
      cleanPropertyData.managedBy = new Types.ObjectId(currentuser.sub);
    } else {
      // fallback to client's accountAdmin
      const accountAdminId = client?.accountAdmin?.toString();
      cleanPropertyData.managedBy = accountAdminId
        ? new Types.ObjectId(accountAdminId)
        : new Types.ObjectId(currentuser.sub); // last resort fallback
    }

    if (cleanPropertyData.assignedStaff?.length) {
      cleanPropertyData.assignedStaff = await this.resolveInitialAssignedStaff(
        cuid,
        cleanPropertyData.assignedStaff.map(String),
        cleanPropertyData.managedBy.toString()
      );
    }

    // Get subscription and check limits
    const subscription = await this.subscriptionDAO.findFirst({ cuid });
    if (!subscription) {
      throw new BadRequestError({
        message: t('common.errors.notFound', { resource: 'Subscription' }),
      });
    }

    const config = subscriptionPlanConfig.getConfig(subscription.planName);
    const maxProperties = config.limits.maxProperties;

    // Uploaded after every check, so a rejected create uploads nothing, and saved with the
    // property in the same write. The pid is chosen here so the S3 keys carry it.
    const pid = generateShortUID();
    const uploads = newFiles?.length
      ? await this.mediaUploadService.uploadRequestFiles(
          { scannedFiles: newFiles },
          {
            resourceName: 'property',
            resourceId: pid,
            fieldName: 'media',
            actorId: currentuser.sub,
          }
        )
      : [];
    const newMedia = this.propertyDAO.buildMediaItems(
      { documents: cleanPropertyData.documents as IPropertyDocument['documents'] },
      uploads,
      currentuser.sub
    );

    let result: IPropertyDocument;
    try {
      const session = await this.propertyDAO.startSession();
      result = await this.propertyDAO.withTransaction(session, async (txSession) => {
        const result = await this.subscriptionDAO.updateResourceCount(
          'property',
          subscription.client,
          1,
          maxProperties,
          txSession
        );

        if (!result) {
          throw new BadRequestError({
            message: `Property limit reached. Your ${subscription.planName} plan allows ${maxProperties} properties (including archived).`,
          });
        }

        // New properties wait for an ownership review (PropertyVerificationService), except
        // company-owned ones added by someone who could verify them anyway.
        const autoVerified = shouldAutoVerifyOnCreate(cleanPropertyData.owner?.type, userRoleEnum);
        const verificationStatus = autoVerified
          ? VerificationStatusEnum.VERIFIED
          : VerificationStatusEnum.UNVERIFIED;

        const newPropertyData = {
          ...cleanPropertyData,
          images: [...(cleanPropertyData.images ?? []), ...newMedia.images],
          documents: [...(cleanPropertyData.documents ?? []), ...newMedia.documents],
          pid,
          cuid,
          approvalStatus,
          approvalDetails,
          verificationStatus,
          ...(autoVerified && {
            verificationDetails: [
              {
                action: 'verified',
                actor: new Types.ObjectId(currentuser.sub),
                timestamp: new Date(),
                notes: AUTO_VERIFIED_NOTE,
              },
            ],
          }),
        } as Partial<IPropertyDocument>;
        const property = await this.propertyDAO.createProperty(newPropertyData, txSession);

        if (!property) {
          throw new BadRequestError({
            message: t('common.errors.operationFailed', { action: 'create property' }),
          });
        }

        return property;
      });
    } catch (error) {
      await this.removeUploadsAfterFailedWrite(uploads, pid);
      throw error;
    }

    this.emitUploadCompleted(uploads, pid, currentuser.sub);

    await this.propertyCache.cacheProperty(cuid, result.id, result);
    await this.propertyCache.invalidatePropertyLists(cuid);
    await this.propertyCache.invalidateLeaseableProperties(cuid);

    if (approvalStatus === PropertyApprovalStatusEnum.PENDING) {
      try {
        await this.notificationService.handlePropertyUpdateNotifications({
          userRole: currentuser.client.role,
          updatedProperty: result,
          propertyName: result.name,
          actorUserId: currentuser.sub,
          actorDisplayName: currentuser.displayName,
          cuid,
          updateData: cleanPropertyData,
          propertyManagerId: result.managedBy?.toString(),
          resource: {
            resourceType: ResourceContext.PROPERTY,
            resourceId: result.id,
            resourceUid: result.pid,
          },
        });
      } catch (notificationError) {
        this.log.error(
          {
            error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
            propertyId: result.pid,
            creatorId: currentuser.sub,
          },
          'Failed to send property creation notification'
        );
      }
    }

    return { success: true, data: await this.withSignedMediaUrls(result), message };
  }

  /** AssetService turns UPLOAD_COMPLETED into document-library asset records. */
  private emitUploadCompleted(uploads: UploadResult[], pid: string, actorId: string): void {
    if (!uploads.length) return;
    this.emitterService.emit(EventTypes.UPLOAD_COMPLETED, {
      results: uploads,
      actorId,
      resourceType: 'document',
      resourceName: 'property',
      resourceId: pid,
      fieldName: 'media',
    });
  }

  /** The write that would have referenced these files failed, so nothing points at them. */
  private async removeUploadsAfterFailedWrite(uploads: UploadResult[], pid: string) {
    try {
      await this.mediaUploadService.removeUploadedFiles(uploads);
    } catch (error) {
      this.log.error({ pid, error }, 'Failed to remove files uploaded for a failed property write');
    }
  }

  /**
   * Media URLs are signed on every read, so the write response signs them too — the client
   * can show the new files straight away. The stored URLs are left untouched.
   */
  private async withSignedMediaUrls(property: IPropertyDocument) {
    const plain = (property.toObject ? property.toObject() : property) as IPropertyDocument;
    if (plain.images?.length) await this.s3Service.signFileUrls(plain.images);
    if (plain.documents?.length) await this.s3Service.signFileUrls(plain.documents);
    return plain;
  }

  /**
   * Applies the assign-staff endpoint's rules to staff picked at creation: every
   * user must be connected to this client, the primary manager is not repeated,
   * and at most MAX_ASSIGNED_STAFF staff are assigned.
   */
  private async resolveInitialAssignedStaff(
    cuid: string,
    requestedUids: string[],
    managedById: string
  ): Promise<Types.ObjectId[]> {
    const idsByUid = await resolveConnectedUserIds(
      this.userDAO,
      cuid,
      requestedUids,
      t('common.errors.notFound', { resource: 'User' })
    );
    const userIds = [...new Set([...idsByUid.values()].map(String))].filter(
      (id) => id !== managedById
    );
    if (userIds.length > MAX_ASSIGNED_STAFF) {
      throw new BadRequestError({
        message: `Cannot assign more than ${MAX_ASSIGNED_STAFF} staff members to a property`,
      });
    }
    return userIds.map((id) => new Types.ObjectId(id));
  }

  /** A property's manager is given by uid and must be an employee connected to this client. */
  private resolvePropertyManagerId(cuid: string, managerUid: string): Promise<Types.ObjectId> {
    return resolveConnectedUserId(
      this.userDAO,
      cuid,
      managerUid,
      'Property manager must be an active employee of this account',
      ROLE_GROUPS.EMPLOYEE_ROLES
    );
  }

  private propertyTypeValidation(propertyData: NewPropertyType): void {
    const { propertyType, maxAllowedUnits = 1, specifications, fees } = propertyData;

    if (!propertyType) return;

    const rules = PropertyTypeManager.getRules(propertyType);
    const errors: string[] = [];

    if (rules.isMultiUnit) {
      if (maxAllowedUnits < rules.minUnits) {
        errors.push(`${propertyType} properties require at least ${rules.minUnits} units`);
      }

      // multi-unit properties bedrooms/bathrooms should be managed at unit level
      if (specifications?.bedrooms && specifications.bedrooms > 0) {
        this.log.warn(
          {
            propertyType,
            bedrooms: specifications.bedrooms,
          },
          `${propertyType} property has bedrooms defined at property level`
        );
      }
    }

    if (propertyType === 'commercial') {
      if (specifications?.bedrooms && specifications.bedrooms > 0) {
        errors.push('Commercial properties should not have bedrooms defined at property level');
      }

      if (!specifications?.totalArea || specifications.totalArea < 200) {
        errors.push('Commercial properties must have at least 200 sq ft of total area');
      }
    }

    if (propertyType === 'industrial') {
      if (!specifications?.lotSize) {
        errors.push('Industrial properties must specify lot size');
      }

      if (!specifications?.totalArea || specifications.totalArea < 1000) {
        errors.push('Industrial properties must have at least 1000 sq ft of total area');
      }
    }

    if (propertyData.occupancyStatus === 'occupied') {
      const rentAmount =
        typeof fees?.rentAmount === 'string' ? parseFloat(fees.rentAmount) : fees?.rentAmount;

      if (!rentAmount || rentAmount <= 0) {
        errors.push('Occupied properties must have a valid rental amount');
      }
    }

    if (errors.length > 0) {
      throw new ValidationRequestError({
        message: t('property.errors.businessRuleValidationFailed'),
        errorInfo: { propertyType: errors },
      });
    }
  }

  async addPropertiesFromCsv(
    cuid: string,
    csvFilePath: string,
    actorId: string,
    columnMapping?: Record<string, string>,
    actorRole?: string
  ): Promise<ISuccessReturnData> {
    if (!csvFilePath || !cuid) {
      throw new BadRequestError({ message: t('property.errors.noCsvFile') });
    }
    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error({ cuid }, 'Client not found');
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    // Pre-check: reject immediately if already at the property limit — avoids queueing a job that will fully fail
    const subscription = await this.subscriptionDAO.findFirst({ cuid, deletedAt: null });
    if (subscription) {
      const config = subscriptionPlanConfig.getConfig(subscription.planName);
      const maxProperties = config.limits.maxProperties;
      if (!isUnlimited(maxProperties)) {
        const currentCount = await this.propertyDAO.countDocuments({ cuid, deletedAt: null });
        if (!isWithinLimit(currentCount, maxProperties)) {
          this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFilePath]);
          throw new BadRequestError({
            message: `Property limit reached. Your ${subscription.planName} plan allows ${maxProperties} properties. Upgrade to add more.`,
          });
        }
      }
    }

    // Same rule as single creation: admins and managers don't need anyone to approve their own
    const jobData = {
      csvFilePath,
      userId: actorId,
      clientInfo: { cuid, clientDisplayName: client.displayName, id: client.id },
      columnMapping: this.sanitizeColumnMapping(columnMapping),
      autoApprove:
        !!actorRole && PROPERTY_APPROVAL_ROLES.includes(convertUserRoleToEnum(actorRole)),
    };

    const propertyQueue = this.queueFactory.getQueue('propertyQueue') as PropertyQueue;
    const job = await propertyQueue.addCsvImportJob(jobData);
    return {
      success: true,
      data: { processId: job.id },
      message: t('property.success.csvImportStarted'),
    };
  }

  async validateCsv(
    cuid: string,
    csvFile: ExtractedMediaFile,
    currentUser: ICurrentUser,
    columnMapping?: Record<string, string>
  ): Promise<ISuccessReturnData> {
    if (!csvFile) {
      throw new BadRequestError({ message: t('property.errors.noCsvUploaded') });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error({ cuid }, 'Client not found');
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    if (csvFile.fileSize > megabytes(10)) {
      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
      throw new BadRequestError({ message: t('property.errors.fileTooLarge') });
    }

    const jobData = {
      userId: currentUser.sub,
      csvFilePath: csvFile.path,
      clientInfo: { cuid, clientDisplayName: client.displayName, id: client.id },
      columnMapping: this.sanitizeColumnMapping(columnMapping),
    };
    const propertyQueue = this.queueFactory.getQueue('propertyQueue') as PropertyQueue;
    const job = await propertyQueue.addCsvValidationJob(jobData);
    return {
      success: true,
      data: { processId: job.id },
      message: t('property.success.csvValidationStarted'),
    };
  }

  /** Drops any mapping entries pointing at a field key we don't recognize. */
  private sanitizeColumnMapping(
    columnMapping?: Record<string, string>
  ): Record<string, string> | undefined {
    if (!columnMapping) return undefined;
    const sanitized = Object.fromEntries(
      Object.entries(columnMapping).filter(([, fieldKey]) => isKnownImportField(fieldKey))
    );
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  /** Field list + optional platform preset for the frontend's column-mapping step. */
  getCsvImportFields(platform?: string) {
    return getImportFieldsResponse(platform);
  }

  /** Built from the processor's own allowed-header list, so it can't drift from what the importer accepts. */
  getCsvTemplate(): string {
    return this.propertyCsvProcessor.generateTemplateCsv();
  }

  async getClientProperties(
    cuid: string,
    currentuser: ICurrentUser,
    queryParams: IPropertyFilterQuery
  ): Promise<
    ISuccessReturnData<{
      items: IPropertyDocument[];
      pagination: IPaginateResult | undefined;
    }>
  > {
    if (!cuid) {
      throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error({ cuid }, 'Client not found');
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const { pagination, filters } = queryParams || {};
    const filter: QueryFilter<IPropertyDocument> = {
      cuid,
      deletedAt: null,
      operationalStatus: { $ne: 'inactive' },
    };

    const scopeClauses: QueryFilter<IPropertyDocument>[] = [];

    const userRole = currentuser.client.role;
    const userRoleEnum = userRole.toUpperCase() as keyof typeof IUserRole;
    if (!PROPERTY_APPROVAL_ROLES.includes(IUserRole[userRoleEnum])) {
      scopeClauses.push({
        $or: [
          { approvalStatus: PropertyApprovalStatusEnum.APPROVED },
          { approvalStatus: PropertyApprovalStatusEnum.PENDING },
        ],
      });
    }

    const accessFilter = await getAccessiblePropertyFilter(this.permissionService, currentuser);
    if (accessFilter) scopeClauses.push(accessFilter);

    if (filters) {
      if (filters.propertyType) {
        filter.propertyType = { $in: filters.propertyType } as any;
      }

      if (filters.operationalStatus) {
        filter.operationalStatus = { $in: filters.operationalStatus } as any;
      }

      if (filters.occupancyStatus) {
        filter.occupancyStatus = filters.occupancyStatus;
      }

      if (filters.priceRange) {
        const priceFilter: any = {};
        if (typeof filters.priceRange.min === 'number') {
          priceFilter.$gte = filters.priceRange.min;
        }
        if (typeof filters.priceRange.max === 'number') {
          priceFilter.$lte = filters.priceRange.max;
        }
        if (Object.keys(priceFilter).length > 0) {
          filter['financialDetails.marketValue'] = priceFilter;
        }
      }

      if (filters.areaRange) {
        const areaFilter: any = {};
        if (typeof filters.areaRange.min === 'number') {
          areaFilter.$gte = filters.areaRange.min;
        }
        if (typeof filters.areaRange.max === 'number') {
          areaFilter.$lte = filters.areaRange.max;
        }
        if (Object.keys(areaFilter).length > 0) {
          filter['specifications.totalArea'] = areaFilter;
        }
      }

      if (filters.location) {
        if (filters.location.city) {
          filter['address.city'] = { $regex: new RegExp(escapeRegExp(filters.location.city), 'i') };
        }
        if (filters.location.state) {
          filter['address.state'] = {
            $regex: new RegExp(escapeRegExp(filters.location.state), 'i'),
          };
        }
        if (filters.location.postCode) {
          filter['address.postCode'] = filters.location.postCode;
        }
      }

      if (filters.dateRange && filters.dateRange.field) {
        const dateFilter: any = {};
        if (filters.dateRange.start) {
          const startDate =
            typeof filters.dateRange.start === 'string'
              ? new Date(filters.dateRange.start)
              : filters.dateRange.start;
          dateFilter.$gte = startDate;
        }
        if (filters.dateRange.end) {
          const endDate =
            typeof filters.dateRange.end === 'string'
              ? new Date(filters.dateRange.end)
              : filters.dateRange.end;
          dateFilter.$lte = endDate;
        }
        if (Object.keys(dateFilter).length > 0) {
          filter[filters.dateRange.field] = dateFilter;
        }
      }

      if (filters.searchTerm && filters.searchTerm.trim()) {
        const searchOr = [
          { name: { $regex: escapeRegExp(filters.searchTerm), $options: 'i' } },
          { pid: { $regex: escapeRegExp(filters.searchTerm), $options: 'i' } },
          { 'address.city': { $regex: escapeRegExp(filters.searchTerm), $options: 'i' } },
          { 'address.state': { $regex: escapeRegExp(filters.searchTerm), $options: 'i' } },
          { 'address.fullAddress': { $regex: escapeRegExp(filters.searchTerm), $options: 'i' } },
        ];

        scopeClauses.push({ $or: searchOr });
      }

      // managedBy is the manager's public uid; an unknown or other-client uid matches nothing
      if (filters.managedBy) {
        const managerIds = await getUserIdsByUid(this.userDAO, cuid, [String(filters.managedBy)]);
        filter.managedBy = managerIds.get(String(filters.managedBy)) ?? new Types.ObjectId();
      }
    }

    if (scopeClauses.length) {
      filter.$and = scopeClauses;
    }

    const opts: IPaginationQuery = {
      page: pagination.page,
      sort: pagination.sort,
      sortBy: pagination.sortBy,
      limit: Math.max(1, Math.min(pagination.limit || 10, 100)),
      skip: calcSkip(pagination.page || 1, pagination.limit || 10),
    };

    const properties = await this.propertyDAO.getPropertiesByClientId(cuid, filter, opts);

    const propertyIds = properties.items.map((p) => (p as any)._id);
    const unitCounts = (propertyIds.length
      ? await this.propertyUnitDAO.aggregate([
          { $match: { propertyId: { $in: propertyIds } } },
          { $group: { _id: '$propertyId', count: { $sum: 1 } } },
        ])
      : []) as unknown as { _id: Types.ObjectId; count: number }[];
    const unitCountMap = new Map(unitCounts.map((u) => [u._id.toString(), u.count]));

    const department = currentuser.employeeInfo?.department as EmployeeDepartment | undefined;
    const itemsWithPreview = await Promise.all(
      properties.items.map(async (property) => {
        const propertyObj = property.toObject ? property.toObject() : property;
        const pendingChangesPreview = generatePendingChangesPreview(property, currentuser);

        // Sign S3 URLs for images (list view thumbnails)
        if (propertyObj.images?.length) {
          await this.s3Service.signFileUrls(propertyObj.images);
        }

        const enriched = {
          ...propertyObj,
          ...(pendingChangesPreview && { pendingChangesPreview }),
          fees: MoneyUtils.formatMoneyDisplay(propertyObj.fees),
          unitInfo: {
            currentUnits: unitCountMap.get(propertyObj._id.toString()) ?? 0,
            maxAllowedUnits: propertyObj.maxAllowedUnits ?? 0,
          },
        };

        return filterPropertyByDepartment(enriched as IPropertyDocument, department);
      })
    );

    return {
      success: true,
      data: {
        items: itemsWithPreview as IPropertyDocument[],
        pagination: properties.pagination,
      },
    };
  }

  async getClientProperty(
    cuid: string,
    pid: string,
    currentUser: ICurrentUser,
    include?: string[]
  ): Promise<ISuccessReturnData<IPropertyWithUnitInfo>> {
    if (!cuid || !pid) {
      throw new BadRequestError({ message: t('property.errors.clientIdAndPropertyIdRequired') });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error({ cuid }, 'Client not found');
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const accessFilter =
      currentUser.client.role === ROLES.STAFF
        ? await getAccessiblePropertyFilter(this.permissionService, currentUser)
        : null;
    const property = await this.propertyDAO.findPropertyWithActiveMedia({
      pid,
      cuid,
      deletedAt: null,
      ...accessFilter,
    });
    if (!property) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    if (currentUser?.client?.role === ROLES.TENANT) {
      const tenantLease = await this.leaseDAO.findFirst({
        'property.id': property._id,
        tenantId: new Types.ObjectId(currentUser.sub),
        cuid,
        deletedAt: null,
      });

      if (!tenantLease) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
      }

      const cuidsEntry = currentUser.clients?.find((c: any) => c.cuid === cuid);
      if (cuidsEntry?.isFormerTenant) {
        return {
          success: true,
          data: {
            pid: property.pid,
            name: property.name,
            address: property.address,
            propertyType: property.propertyType,
          } as any,
          message: t('common.success.retrieved', { resource: 'Property' }),
        };
      }

      return this.buildTenantPropertyResponse(property);
    }

    const unitInfo = await this.getUnitInfoForProperty(property);

    // Fetch property manager details
    let propertyManager = null;
    // Public uid of the manager, so edit forms can preselect them without the internal _id
    let managedByUid: string | null = null;
    if (property.managedBy) {
      const manager = await getUserContact(this.profileDAO, property.managedBy, {
        excludeDeleted: true,
      });

      if (manager) {
        propertyManager = {
          fullName: manager.fullName,
          email: manager.email || '',
          phoneNumber: manager.phoneNumber || '',
        };
      }
      managedByUid =
        manager?.uid ??
        (await getUidsByUserId(this.userDAO, [property.managedBy])).get(
          property.managedBy.toString()
        ) ??
        null;
    }

    // Fetch assigned staff details
    let assignedStaffList: any[] = [];
    if (property.assignedStaff?.length) {
      const staffProfiles = await this.profileDAO.list(
        { user: { $in: property.assignedStaff }, deletedAt: null },
        {
          projection:
            'personalInfo.firstName personalInfo.lastName personalInfo.displayName employeeInfo.department user',
          populate: { path: 'user', select: 'email uid' },
        }
      );
      assignedStaffList = staffProfiles.items.map((profile: any) => ({
        uid: profile.user?.uid,
        email: profile.user?.email,
        // Real name first — displayName can be a business name used for emails
        fullName:
          `${profile.personalInfo?.firstName || ''} ${profile.personalInfo?.lastName || ''}`.trim() ||
          profile.personalInfo?.displayName ||
          profile.user?.email,
        displayName: profile.personalInfo?.displayName,
        department: profile.employeeInfo?.department,
      }));
    }

    // Calculate property metrics
    const metrics = await this.calculatePropertyMetrics(
      cuid,
      property._id.toString(),
      unitInfo,
      property
    );

    // Fetch include data with Redis caching (user-independent, safe to cache)
    const includeParams = include || [];
    let paymentHistory: any[] | undefined;
    let maintenanceHistory: any[] | undefined;
    let leaseHistory: any[] | undefined;
    let inspectionHistory: any[] | undefined;

    // Check cache for include data
    const cachedDetail =
      includeParams.length > 0
        ? await this.propertyCache.getPropertyDetail(cuid, pid, includeParams)
        : null;

    if (cachedDetail?.success && cachedDetail.data) {
      const cached =
        typeof cachedDetail.data === 'string' ? JSON.parse(cachedDetail.data) : cachedDetail.data;
      paymentHistory = cached.paymentHistory;
      maintenanceHistory = cached.maintenanceHistory;
      leaseHistory = cached.leaseHistory;
      inspectionHistory = cached.inspectionHistory;
    } else {
      // Cache miss — fetch from DB
      if (includeParams.includes('payments') || includeParams.includes('all')) {
        const leasesResult = await this.leaseDAO.list(
          {
            'property.id': new Types.ObjectId(property._id.toString()),
            cuid,
            deletedAt: null,
          },
          { projection: '_id' },
          true
        );

        const leaseIds = leasesResult.items.map((l: any) => l._id.toString());
        if (leaseIds.length > 0) {
          const paymentsResult = await this.paymentDAO.list(
            {
              cuid,
              lease: { $in: leaseIds },
              deletedAt: null,
            },
            {
              sort: { dueDate: -1 },
              limit: 50,
              populate: [
                { path: 'tenant', select: 'personalInfo.firstName personalInfo.lastName' },
                { path: 'lease', select: 'leaseNumber property' },
              ],
            },
            true
          );
          paymentHistory = paymentsResult.items;
        }
      }

      if (includeParams.includes('maintenance') || includeParams.includes('all')) {
        const mrResult = await this.maintenanceRequestDAO.list(
          {
            propertyId: property._id,
            cuid,
            deletedAt: null,
          },
          {
            sort: { createdAt: -1 },
            limit: 20,
            // The technician is identified publicly by uid; the internal user ref stays server-side
            projection: { 'assignedTechnician.userId': 0 },
            populate: [
              { path: 'propertyId', select: 'pid name address' },
              {
                path: 'vendorId',
                select: 'uid email',
                populate: {
                  path: 'profile',
                  select: 'personalInfo.firstName personalInfo.lastName',
                },
              },
              { path: 'invoiceId', select: 'amountInCents status' },
            ],
          },
          true
        );
        maintenanceHistory = mrResult.items;
      }

      if (includeParams.includes('leases') || includeParams.includes('all')) {
        const leasesResult = await this.leaseDAO.list(
          {
            'property.id': new Types.ObjectId(property._id.toString()),
            cuid,
            deletedAt: null,
          },
          {
            sort: { 'duration.endDate': -1 },
            limit: 20,
            projection:
              'luid leaseNumber status type duration fees.rentAmount fees.currency tenantId',
            populate: [
              {
                path: 'tenantId',
                select: 'email uid',
                populate: {
                  path: 'profile',
                  select: 'personalInfo.firstName personalInfo.lastName',
                },
              },
            ],
          },
          true
        );
        leaseHistory = leasesResult.items;
      }

      if (includeParams.includes('inspections') || includeParams.includes('all')) {
        const inspResult = await this.inspectionDAO.listByClient(cuid, {
          propertyId: property._id.toString(),
          limit: 20,
        });
        inspectionHistory = inspResult.items;
      }

      // Cache the include data for next request
      if (includeParams.length > 0) {
        await this.propertyCache.cachePropertyDetail(cuid, pid, includeParams, {
          paymentHistory,
          maintenanceHistory,
          leaseHistory,
          inspectionHistory,
        });
      }
    }

    const hasLeaseHistory = await this.leaseDAO.hasNonDraftLeaseForProperty(
      property._id.toString(),
      cuid
    );

    const propertyObj = property.toObject ? property.toObject() : property;
    const pendingChangesPreview = generatePendingChangesPreview(property, currentUser);

    // Sign S3 URLs for documents and images
    if (propertyObj.documents?.length) {
      await this.s3Service.signFileUrls(propertyObj.documents);
    }
    if (propertyObj.images?.length) {
      await this.s3Service.signFileUrls(propertyObj.images);
    }

    // Compute authorization status for external/self-owned properties
    const authorizationStatus = this.computeAuthorizationStatus(propertyObj);

    const propertyWithPreview = {
      ...propertyObj,
      ...(pendingChangesPreview && { pendingChangesPreview }),
      fees: MoneyUtils.formatMoneyDisplay(propertyObj.fees),
      manager: propertyManager,
      managedByUid,
      assignedStaff: assignedStaffList,
    };

    const department = currentUser.employeeInfo?.department as EmployeeDepartment | undefined;
    const filteredProperty = filterPropertyByDepartment(
      propertyWithPreview as IPropertyDocument,
      department
    );
    const hideFinancials = isFinancialRestricted(department);
    const compliance = this.buildPropertyCompliance(propertyObj);

    return {
      success: true,
      data: {
        property: filteredProperty as IPropertyDocument,
        authorizationStatus,
        hasLeaseHistory,
        unitInfo,
        compliance,
        metrics: hideFinancials ? undefined : metrics,
        ...(!hideFinancials && paymentHistory !== undefined && { paymentHistory }),
        ...(canViewMaintenance(department) &&
          maintenanceHistory !== undefined && { maintenanceHistory }),
        ...(!hideFinancials && leaseHistory !== undefined && { leaseHistory }),
        ...(canViewInspections(department) &&
          inspectionHistory !== undefined && { inspectionHistory }),
      },
    };
  }

  /**
   * Return jurisdiction compliance reference data for a single property, for
   * lightweight consumers (lease create/edit forms) that only need the
   * jurisdiction guideline + notice rules + forms, not the full property detail.
   */
  async getPropertyCompliance(
    cuid: string,
    pid: string
  ): Promise<ISuccessReturnData<{ compliance: IPropertyCompliance }>> {
    if (!cuid || !pid) {
      throw new BadRequestError({ message: t('property.errors.clientIdAndPropertyIdRequired') });
    }

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    return {
      success: true,
      data: { compliance: this.buildPropertyCompliance(property) },
    };
  }

  /**
   * Return jurisdiction compliance reference for a free-text state/province
   * (no saved property needed). Used by the property create/edit form, which
   * reacts to the province field as the user fills it in.
   */
  async getComplianceByState(
    cuid: string,
    state: string
  ): Promise<ISuccessReturnData<{ compliance: IPropertyCompliance }>> {
    if (!cuid) {
      throw new BadRequestError({ message: t('property.errors.clientIdAndPropertyIdRequired') });
    }

    return {
      success: true,
      data: { compliance: this.buildComplianceForState(state) },
    };
  }

  /**
   * What a current tenant may see of their property: the basics and who manages it. Never the
   * portfolio metrics, other tenants' leases, payments or maintenance, staff or documents.
   */
  private async buildTenantPropertyResponse(
    property: IPropertyDocument
  ): Promise<ISuccessReturnData<IPropertyWithUnitInfo>> {
    let manager = null;
    if (property.managedBy) {
      const contact = await getUserContact(this.profileDAO, property.managedBy, {
        excludeDeleted: true,
      });
      if (contact) {
        manager = {
          fullName: contact.fullName,
          email: contact.email || '',
          phoneNumber: contact.phoneNumber || '',
        };
      }
    }

    const images = property.toObject ? property.toObject().images : property.images;
    if (images?.length) await this.s3Service.signFileUrls(images);

    return {
      success: true,
      data: {
        property: {
          pid: property.pid,
          name: property.name,
          address: property.address,
          propertyType: property.propertyType,
          specifications: property.specifications,
          images: images ?? [],
          manager,
        } as unknown as IPropertyDocument,
      },
      message: t('common.success.retrieved', { resource: 'Property' }),
    };
  }

  /**
   * Build jurisdiction compliance reference data from a property document (reads
   * `address.state`). See `buildComplianceForState` for the core logic.
   */
  private buildPropertyCompliance(property: any): IPropertyCompliance {
    return this.buildComplianceForState(property?.address?.state);
  }

  /**
   * Build jurisdiction compliance reference data for a free-text state/province.
   * Scoped to jurisdiction + current-year guideline + notice rules + government
   * forms — no rent math. Returns `isSupported: false` for unknown jurisdictions.
   */
  private buildComplianceForState(state?: string | null): IPropertyCompliance {
    const unsupported: IPropertyCompliance = {
      jurisdiction: null,
      rentGuideline: null,
      rentIncreaseRules: null,
      forms: [],
      isSupported: false,
    };

    const code = normalizeStateToCode(state);
    if (!code) return unsupported;

    const jurisdiction = jurisdictionRulesConfig.getJurisdiction(code);
    if (!jurisdiction) return unsupported;

    const currentYear = new Date().getFullYear();
    const guideline = jurisdictionRulesConfig.getRentGuideline(code, currentYear);

    return {
      jurisdiction: {
        code: jurisdiction.code,
        name: jurisdiction.name,
        legislation: jurisdiction.legislation,
      },
      rentGuideline: guideline
        ? {
            year: guideline.year,
            guidelinePercentage: guideline.percentage,
            source: guideline.source,
          }
        : null,
      rentIncreaseRules: {
        noticePeriodDays: jurisdiction.rentIncreaseRules.noticePeriodDays,
        noticeForm: jurisdiction.rentIncreaseRules.noticeForm,
        minMonthsBetweenIncreases: jurisdiction.rentIncreaseRules.minMonthsBetweenIncreases,
        exemptionNote: jurisdiction.rentIncreaseRules.notes,
      },
      forms: jurisdictionRulesConfig.getForms(code),
      isSupported: true,
    };
  }

  private computeAuthorizationStatus(property: any): {
    isAuthorized: boolean;
    reason?: string;
    daysUntilExpiry?: number;
  } {
    if (property.owner?.type === OwnershipType.COMPANY_OWNED) {
      return { isAuthorized: true };
    }

    if (!property.authorization) {
      return {
        isAuthorized: false,
        reason:
          'No management authorization on file. Upload management agreement to manage this property.',
      };
    }

    if (!property.authorization.isActive) {
      return {
        isAuthorized: false,
        reason: 'Management authorization is inactive.',
      };
    }

    if (property.authorization.expiresAt) {
      const expiryDate = new Date(property.authorization.expiresAt);
      const today = new Date();

      if (expiryDate < today) {
        return {
          isAuthorized: false,
          reason: `Management authorization expired on ${expiryDate.toLocaleDateString()}.`,
        };
      }

      const daysUntilExpiry = Math.ceil(
        (expiryDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24)
      );

      return { isAuthorized: true, daysUntilExpiry };
    }

    return { isAuthorized: true };
  }

  async updateClientProperty(
    ctx: {
      cuid: string;
      pid: string;
      currentuser: ICurrentUser;
      hardDelete?: boolean;
      // Staff edits upload these with the change set and hold them for approval
      newFiles?: ExtractedMediaFile[];
    },
    updateData: Partial<IPropertyDocument>
  ): Promise<ISuccessReturnData> {
    const { cuid, pid, hardDelete = false } = ctx;

    // Validate input and permissions
    if (!cuid || !pid) {
      throw new BadRequestError({ message: t('property.errors.clientIdAndPropertyIdRequired') });
    }

    // owner is select: false — needed for ownership history and to re-verify a moved address
    const selectOpts =
      updateData.owner || updateData.address ? { select: '+owner +ownershipHistory' } : {};
    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null }, selectOpts);
    if (!property) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    // Check user authorization
    const userRole = ctx.currentuser.client.role;
    const userRoleEnum = convertUserRoleToEnum(userRole);
    if (
      !PROPERTY_STAFF_ROLES.includes(userRoleEnum) &&
      !PROPERTY_APPROVAL_ROLES.includes(userRoleEnum)
    ) {
      throw new ForbiddenError({ message: t('common.errors.insufficientPermissions') });
    }

    // Process update data
    const { images, documents, ...restUpdateData } = updateData;
    const cleanUpdateData: Partial<IPropertyDocument> = { ...restUpdateData };

    // The new manager arrives as a user uid; staff edits hold the resolved ObjectId for approval
    if (cleanUpdateData.managedBy) {
      cleanUpdateData.managedBy = await this.resolvePropertyManagerId(
        cuid,
        String(cleanUpdateData.managedBy)
      );
    }

    // Parse money fields
    if (cleanUpdateData.fees) {
      cleanUpdateData.fees = MoneyUtils.parseMoneyInput(cleanUpdateData.fees);
    }

    // Currency is the account's, set at creation. Edits keep it: the schema fills in USD
    // for any fees payload without one, which would otherwise overwrite it.
    if (cleanUpdateData.fees && property.fees?.currency) {
      cleanUpdateData.fees.currency = property.fees.currency;
    }

    // Sanitize HTML content
    if (cleanUpdateData.description?.text) {
      cleanUpdateData.description = {
        text: sanitizeHtml(cleanUpdateData.description.text),
        html: sanitizeHtml(cleanUpdateData.description.html || ''),
      };
    }

    // A media array present in the payload — even an empty one, meaning "all
    // removed" — replaces the stored list. Items flagged as deleted are dropped.
    // Asset cleanup runs only once the change is actually applied (below for
    // direct updates, on approval for staff edits).
    if (images !== undefined) {
      cleanUpdateData.images = withoutPendingUploads(
        images.filter((item) => item.status !== 'deleted')
      );
    }
    if (documents !== undefined) {
      cleanUpdateData.documents = withoutPendingUploads(
        documents.filter((item) => item.status !== 'deleted')
      );
    }

    // Validate occupancy status change
    if (cleanUpdateData.occupancyStatus) {
      validateOccupancyStatusChange(property, cleanUpdateData);
    }

    // Enforce lease-history immutability (applies to all roles — no admin bypass)
    await validatePropertyLeaseImmutableFields(property, cuid, cleanUpdateData, this.leaseDAO);

    const isApprover = PROPERTY_APPROVAL_ROLES.includes(userRoleEnum);
    const existingPending = property.pendingChanges as IPendingChanges | null | undefined;
    const pendingChangesInfo = existingPending
      ? {
          updatedBy: existingPending.updatedBy?.toString(),
          displayName: existingPending.displayName || 'Unknown User',
          updatedAt: existingPending.updatedAt,
        }
      : null;

    // Staff save operational fields straight away; the rest wait for a manager
    const { direct, held } = isApprover
      ? { direct: cleanUpdateData, held: {} as Partial<IPropertyDocument> }
      : splitStaffPropertyChanges(property, cleanUpdateData);
    const heldFields = Object.keys(held);

    // Only one person's changes can wait at a time
    if (
      heldFields.length &&
      pendingChangesInfo?.updatedBy &&
      pendingChangesInfo.updatedBy !== ctx.currentuser.sub
    ) {
      const lockedAt = pendingChangesInfo.updatedAt
        ? new Date(pendingChangesInfo.updatedAt).toLocaleString()
        : 'recently';
      throw new BadRequestError({
        message: `Cannot edit property - ${pendingChangesInfo.displayName} has pending changes since ${lockedAt}. Changes must be approved or rejected before further edits can be made.`,
      });
    }

    // A duplicate address fails now, not when a manager approves it
    if (held.address && isAddressMove(property, held.address)) {
      await assertAddressAvailable(this.propertyDAO, String(held.address.fullAddress), cuid, pid);
    }

    const actorId = new Types.ObjectId(ctx.currentuser.sub);
    const { address: directAddress, ...directFields } = direct;
    const updateOperation: Record<string, any> = {
      $set: { ...createSafeMongoUpdate(directFields), lastModifiedBy: actorId },
      $push: {},
    };

    let overrideMessage = '';
    if (isApprover) {
      if (pendingChangesInfo) {
        overrideMessage = ` (overriding pending changes from ${pendingChangesInfo.displayName})`;
        this.log.info(
          {
            propertyId: property.id,
            adminId: ctx.currentuser.sub,
            originalRequesterId: pendingChangesInfo.updatedBy,
          },
          'Admin overriding pending changes'
        );
      }

      updateOperation.$set.approvalStatus = PropertyApprovalStatusEnum.APPROVED;
      updateOperation.$set.pendingChanges = null;
      updateOperation.$push.approvalDetails = {
        timestamp: new Date(),
        action: pendingChangesInfo ? 'overridden' : 'updated',
        actor: actorId,
        ...(overrideMessage && { notes: `Direct update${overrideMessage}` }),
      };

      const ownershipEntry = buildOwnershipHistoryEntry(
        property,
        cleanUpdateData.owner,
        actorId,
        'Ownership updated'
      );
      if (ownershipEntry) updateOperation.$push.ownershipHistory = ownershipEntry;
    } else if (heldFields.length) {
      updateOperation.$set.pendingChanges = this.buildStaffPendingChanges(
        ctx.currentuser,
        existingPending,
        held
      );
      // A live property stays approved — and leasable — while the edit waits; a new or
      // rejected one goes back into review
      if (
        property.approvalStatus &&
        property.approvalStatus !== PropertyApprovalStatusEnum.APPROVED
      ) {
        updateOperation.$set.approvalStatus = PropertyApprovalStatusEnum.PENDING;
      }
    }

    if (directAddress) {
      mergeUpdateOperations(
        updateOperation,
        await buildAddressUpdate(
          { propertyDAO: this.propertyDAO, geoCoderService: this.geoCoderService, log: this.log },
          {
            cuid,
            property,
            incoming: directAddress as any,
            ownerType: direct.owner?.type,
            actorRole: userRoleEnum,
            actorId: ctx.currentuser.sub,
          }
        )
      );
    }

    // New files are saved in this same write. An edited list in the payload replaces the
    // stored one, so the uploads go after it — Mongo rejects $set and $push on one path.
    const uploads = ctx.newFiles?.length
      ? await this.mediaUploadService.uploadRequestFiles(
          { scannedFiles: ctx.newFiles },
          {
            resourceName: 'property',
            resourceId: pid,
            fieldName: 'media',
            actorId: ctx.currentuser.sub,
          }
        )
      : [];
    const newMedia = this.propertyDAO.buildMediaItems(property, uploads, ctx.currentuser.sub);
    for (const field of ['images', 'documents'] as const) {
      const uploaded = newMedia[field] as any[];
      if (!uploaded.length) continue;

      if (direct[field] !== undefined) {
        updateOperation.$set[field] = [...(direct[field] as any[]), ...uploaded];
      } else {
        updateOperation.$push[field] = { $each: uploaded };
      }
    }
    if (!Object.keys(updateOperation.$push).length) delete updateOperation.$push;

    const filter: Record<string, unknown> = {
      cuid,
      pid,
      deletedAt: null,
      // A submission that lands between the read above and this write must not be overwritten
      ...(heldFields.length &&
        (pendingChangesInfo
          ? { 'pendingChanges.updatedAt': pendingChangesInfo.updatedAt }
          : { pendingChanges: null })),
    };

    let result: IPropertyDocument | null = null;
    try {
      result = await this.propertyDAO.update(filter, updateOperation);
    } finally {
      if (!result) await this.removeUploadsAfterFailedWrite(uploads, pid);
    }

    if (!result) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'update property' }),
      });
    }

    this.emitUploadCompleted(uploads, pid, ctx.currentuser.sub);

    if (isApprover) {
      const discardedMedia = pendingMediaItems(existingPending?.pendingMedia);
      if (discardedMedia.length) {
        try {
          await this.mediaUploadService.removeUploadedFiles(discardedMedia, { deleteAssets: true });
        } catch (error) {
          this.log.error({ pid, error }, 'Failed to delete files from overridden pending changes');
        }
      }
    }

    // The update is already applied — a cleanup failure is logged, not thrown.
    try {
      await cleanUpRemovedPropertyMedia(
        this.mediaUploadService,
        property,
        { images: direct.images, documents: direct.documents },
        ctx.currentuser.sub,
        hardDelete
      );
    } catch (error) {
      this.log.error({ pid, error }, 'Failed to clean up removed property media');
    }

    // If managedBy changed, remove new manager from assignedStaff (can't be both)
    if (direct.managedBy && result.assignedStaff?.length) {
      const newManagerId = direct.managedBy.toString();
      if (result.assignedStaff.some((id: any) => id.toString() === newManagerId)) {
        await this.propertyDAO.update(
          { _id: result._id },
          { $pull: { assignedStaff: new Types.ObjectId(newManagerId) } }
        );
      }
    }

    await this.propertyCache.invalidateProperty(ctx.cuid, result.id);
    await this.propertyCache.invalidatePropertyDetail(ctx.cuid, result.pid);
    await this.propertyCache.invalidatePropertyLists(ctx.cuid);
    await this.propertyCache.invalidateLeaseableProperties(ctx.cuid);

    if (isApprover) {
      await this.handleUpdateNotifications(ctx, result, cleanUpdateData, true);
      if (pendingChangesInfo?.updatedBy) {
        await this.notifyStaffOfOverride(ctx, property, pendingChangesInfo.updatedBy);
      }
    } else if (heldFields.length) {
      await this.handleUpdateNotifications(ctx, result, held, false);
    }

    const savedDirectly = Object.keys(direct).length > 0 || uploads.length > 0;
    let message = `${t('common.success.updated', { resource: 'Property' })}${overrideMessage}`;
    if (heldFields.length) {
      message = savedDirectly
        ? t('property.success.savedWithChangesForApproval')
        : t('property.success.changesSubmittedForApproval');
    }

    return {
      success: true,
      // heldForApproval: the fields of this edit that wait for a manager
      data: { ...(await this.withSignedMediaUrls(result)), heldForApproval: heldFields },
      message,
    };
  }

  private async notifyStaffOfOverride(
    ctx: { cuid: string; currentuser: ICurrentUser },
    property: IPropertyDocument,
    originalRequesterId: string
  ): Promise<void> {
    try {
      await this.notificationService.notifyPendingChangesOverridden(
        property.pid,
        property.name || 'Unknown Property',
        ctx.currentuser.sub,
        ctx.currentuser.displayName,
        originalRequesterId,
        ctx.cuid,
        {
          address: property.address?.fullAddress,
          overriddenAt: new Date(),
          overrideReason: 'Direct admin update with higher priority',
        }
      );
    } catch (notificationError) {
      this.log.error(
        {
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
          propertyId: property.pid,
          adminId: ctx.currentuser.sub,
          originalRequesterId,
        },
        'Failed to send override notification to staff'
      );
    }
  }

  /** A re-edit adds to the earlier submission and keeps any files it already holds. */
  private buildStaffPendingChanges(
    currentuser: ICurrentUser,
    existingPendingChanges: IPendingChanges | null | undefined,
    held: Partial<IPropertyDocument>
  ): Record<string, unknown> {
    // Staff uploads are saved directly now; this only carries files an older submission held
    const pendingMedia = existingPendingChanges?.pendingMedia;

    return {
      ...mergePendingFieldChanges(existingPendingChanges, held),
      updatedBy: new Types.ObjectId(currentuser.sub),
      updatedAt: new Date(),
      displayName: currentuser.fullname,
      ...(pendingMediaItems(pendingMedia).length > 0 && { pendingMedia }),
    };
  }

  /**
   * Helper method to handle update notifications
   */
  private async handleUpdateNotifications(
    ctx: { cuid: string; currentuser: ICurrentUser },
    updatedProperty: IPropertyDocument,
    updateData: Partial<IPropertyDocument>,
    isDirectUpdate: boolean
  ): Promise<void> {
    try {
      await this.notificationService.handlePropertyUpdateNotifications({
        userRole: ctx.currentuser.client.role,
        updatedProperty,
        propertyName: updatedProperty.name || 'Unknown Property',
        actorUserId: ctx.currentuser.sub,
        actorDisplayName: ctx.currentuser.displayName,
        cuid: ctx.cuid,
        updateData,
        propertyManagerId: updatedProperty.managedBy?.toString(),
        isDirectUpdate,
        resource: {
          resourceType: ResourceContext.PROPERTY,
          resourceId: updatedProperty.id,
          resourceUid: updatedProperty.pid,
        },
      });
    } catch (notificationError) {
      this.log.error(
        {
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
          propertyId: updatedProperty.pid,
          userId: ctx.currentuser.sub,
          isDirectUpdate,
        },
        'Failed to send update notification'
      );
    }
  }

  async getPendingApprovals(
    cuid: string,
    currentuser: ICurrentUser,
    pagination: IPaginationQuery
  ): Promise<ISuccessReturnData<{ items: IPropertyDocument[]; pagination?: IPaginateResult }>> {
    return this.propertyApprovalService.getPendingApprovals(cuid, currentuser, pagination);
  }

  async approveProperty(
    cuid: string,
    pid: string,
    currentuser: ICurrentUser,
    notes?: string
  ): Promise<ISuccessReturnData> {
    return this.propertyApprovalService.approveProperty(cuid, pid, currentuser, notes);
  }

  async rejectProperty(
    cuid: string,
    pid: string,
    currentuser: ICurrentUser,
    reason: string
  ): Promise<ISuccessReturnData> {
    return this.propertyApprovalService.rejectProperty(cuid, pid, currentuser, reason);
  }

  async bulkApproveProperties(
    cuid: string,
    propertyIds: string[],
    currentuser: ICurrentUser
  ): Promise<ISuccessReturnData> {
    return this.propertyApprovalService.bulkApproveProperties(cuid, propertyIds, currentuser);
  }

  async bulkRejectProperties(
    cuid: string,
    propertyIds: string[],
    currentuser: ICurrentUser,
    reason: string
  ): Promise<ISuccessReturnData> {
    return this.propertyApprovalService.bulkRejectProperties(
      cuid,
      propertyIds,
      currentuser,
      reason
    );
  }

  // ── Verification delegation ──────────────────────────────────────────

  async getPendingVerifications(
    cuid: string,
    currentuser: ICurrentUser,
    pagination: IPaginationQuery
  ) {
    return this.propertyVerificationService.getPendingVerifications(cuid, currentuser, pagination);
  }

  async verifyProperty(cuid: string, pid: string, currentuser: ICurrentUser, notes?: string) {
    return this.propertyVerificationService.verifyProperty(cuid, pid, currentuser, notes);
  }

  async rejectVerification(cuid: string, pid: string, currentuser: ICurrentUser, reason: string) {
    return this.propertyVerificationService.rejectVerification(cuid, pid, currentuser, reason);
  }

  async grantVerificationGracePeriod(
    cuid: string,
    pid: string,
    currentuser: ICurrentUser,
    expiresAt: string | Date,
    notes?: string
  ) {
    return this.propertyVerificationService.grantGracePeriod(
      cuid,
      pid,
      currentuser,
      expiresAt,
      notes
    );
  }

  async getMyPropertyRequests(
    cuid: string,
    currentuser: ICurrentUser,
    filters: {
      approvalStatus?: 'pending' | 'approved' | 'rejected';
      pagination: IPaginationQuery;
    }
  ): Promise<ISuccessReturnData<{ items: IPropertyDocument[]; pagination?: IPaginateResult }>> {
    const filter: QueryFilter<IPropertyDocument> = {
      cuid,
      deletedAt: null,
      createdBy: new Types.ObjectId(currentuser.sub),
    };

    if (filters.approvalStatus) {
      filter.approvalStatus = filters.approvalStatus;
    }

    const opts: IPaginationQuery = {
      page: filters.pagination.page || 1,
      limit: Math.max(1, Math.min(filters.pagination.limit || 10, 100)),
      sort: filters.pagination.sort || '-createdAt',
      sortBy: filters.pagination.sortBy || 'createdAt',
      skip: ((filters.pagination.page || 1) - 1) * (filters.pagination.limit || 10),
    };

    const properties = await this.propertyDAO.getPropertiesByClientId(cuid, filter, opts);

    return {
      success: true,
      data: {
        items: properties.items,
        pagination: properties.pagination,
      },
      message: t('common.success.retrieved', { resource: 'Property requests' }),
    };
  }

  /**
   * Helper method to find the original requester from approvalDetails array
   */

  async archiveClientProperty(
    cuid: string,
    pid: string,
    currentUser: ICurrentUser
  ): Promise<ISuccessReturnData> {
    if (!cuid || !pid) {
      this.log.error('Client ID and Property ID are required');
      throw new BadRequestError({ message: t('property.errors.clientIdAndPropertyIdRequired') });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error({ cuid }, 'Client not found');
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const property = await this.propertyDAO.findFirst({
      pid,
      cuid,
      deletedAt: null,
    });
    if (!property) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    // Manager only holds delete:mine — the route lets them through on that grant alone,
    // so enforce ownership here using the property already loaded above.
    if (
      currentUser.client.role === ROLES.MANAGER &&
      property.createdBy?.toString() !== currentUser.sub
    ) {
      throw new ForbiddenError({ message: t('property.errors.notPropertyOwner') });
    }

    // Business Rule: Cannot archive property with active leases
    const activeLeases = await this.leaseDAO.list(
      {
        cuid,
        'property.id': property._id,
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE] },
        deletedAt: null,
      },
      {},
      true
    );

    if (activeLeases.items.length > 0) {
      throw new ValidationRequestError({
        message: 'Cannot archive property with active or pending leases',
        errorInfo: {
          property: [
            `This property has ${activeLeases.items.length} active or pending lease(s). Please terminate or cancel all leases before archiving the property.`,
          ],
        },
      });
    }

    // Business Rule: Cannot archive property with unsettled payments
    const allLeases = await this.leaseDAO.list(
      { cuid, 'property.id': property._id, deletedAt: null },
      { projection: { _id: 1 } },
      true
    );
    if (allLeases.items.length > 0) {
      const { items: unsettledPayments } = await this.paymentDAO.list(
        {
          cuid,
          lease: { $in: allLeases.items.map((l) => l._id) },
          status: {
            $in: [
              PaymentRecordStatus.PENDING,
              PaymentRecordStatus.OVERDUE,
              PaymentRecordStatus.PROCESSING,
            ],
          },
          deletedAt: null,
        },
        { limit: 1 }
      );
      if (unsettledPayments.length > 0) {
        throw new ValidationRequestError({
          message: 'Cannot archive property with unsettled payments',
          errorInfo: {
            property: ['Resolve or cancel all pending/overdue payments before archiving.'],
          },
        });
      }
    }

    const archivedProperty = await this.propertyDAO.archiveProperty(property.id, currentUser.sub);

    if (!archivedProperty) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'archive property' }),
      });
    }

    await this.propertyCache.invalidateProperty(cuid, property.id);
    await this.propertyCache.invalidatePropertyLists(cuid);
    await this.notificationService.archiveNotificationsForProperties(cuid, [pid]);

    return {
      success: true,
      data: null,
      message: t('common.success.archived', { resource: 'Property' }),
    };
  }

  async batchArchiveProperties(
    cuid: string,
    pids: string[],
    currentUser: ICurrentUser
  ): Promise<ISuccessReturnData> {
    if (!cuid || !pids?.length) {
      throw new BadRequestError({ message: 'Client ID and at least one property ID are required' });
    }

    // 1. Fetch all target properties in one query
    const properties = await this.propertyDAO.list(
      { pid: { $in: pids }, cuid, deletedAt: null },
      { projection: { _id: 1, pid: 1, createdBy: 1 } },
      true
    );

    if (!properties.items.length) {
      throw new NotFoundError({ message: 'No matching properties found' });
    }

    // Manager only holds delete:mine — the route lets them through on that grant alone,
    // so enforce ownership here for every property in the batch using the records already loaded.
    if (currentUser.client.role === ROLES.MANAGER) {
      const notOwned = properties.items.some((p) => p.createdBy?.toString() !== currentUser.sub);
      if (notOwned) {
        throw new ForbiddenError({ message: t('property.errors.notPropertyOwner') });
      }
    }

    const propertyIds = properties.items.map((p) => p._id);

    // 2. Business rule: check for active/pending leases across all properties in one query
    const activeLeases = await this.leaseDAO.list(
      {
        cuid,
        'property.id': { $in: propertyIds },
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE] },
        deletedAt: null,
      },
      { projection: { 'property.id': 1 } },
      true
    );

    if (activeLeases.items.length > 0) {
      throw new ValidationRequestError({
        message: 'Cannot archive properties with active or pending leases',
        errorInfo: {
          properties: [
            'One or more properties have active or pending leases. Terminate or cancel all leases first.',
          ],
        },
      });
    }

    // 3. Business rule: check for unsettled payments across all properties in one query
    const allLeases = await this.leaseDAO.list(
      { cuid, 'property.id': { $in: propertyIds }, deletedAt: null },
      { projection: { _id: 1 } },
      true
    );

    if (allLeases.items.length > 0) {
      const { items: unsettledPayments } = await this.paymentDAO.list(
        {
          cuid,
          lease: { $in: allLeases.items.map((l) => l._id) },
          status: {
            $in: [
              PaymentRecordStatus.PENDING,
              PaymentRecordStatus.OVERDUE,
              PaymentRecordStatus.PROCESSING,
            ],
          },
          deletedAt: null,
        },
        { limit: 1 }
      );

      if (unsettledPayments.length > 0) {
        throw new ValidationRequestError({
          message: 'Cannot archive properties with unsettled payments',
          errorInfo: {
            properties: ['Resolve or cancel all pending/overdue payments before archiving.'],
          },
        });
      }
    }

    // 4. Single updateMany — soft-delete all properties at once
    const result = await this.propertyDAO.updateMany(
      { _id: { $in: propertyIds } },
      { $set: { deletedAt: new Date(), lastModifiedBy: currentUser.sub } }
    );

    // 5. Invalidate cache once
    await this.propertyCache.invalidatePropertyLists(cuid);
    await this.notificationService.archiveNotificationsForProperties(
      cuid,
      properties.items.map((p) => p.pid)
    );

    return {
      success: true,
      data: { archived: result.modifiedCount },
      message: `${result.modifiedCount} properties archived successfully`,
    };
  }

  async unarchiveClientProperty(cuid: string, pid: string): Promise<ISuccessReturnData> {
    if (!cuid || !pid) {
      this.log.error('Client ID and Property ID are required');
      throw new BadRequestError({ message: t('property.errors.clientIdAndPropertyIdRequired') });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error({ cuid }, 'Client not found');
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    // Find archived property
    const property = await this.propertyDAO.findFirst({
      pid,
      cuid,
      deletedAt: { $ne: null },
    });

    if (!property) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Archived property' }),
      });
    }

    // Check subscription limits - properties count cumulatively (active + archived)
    // This is already accounted for, but we verify active properties don't exceed limits
    const subscription = await this.subscriptionDAO.findFirst({ cuid });
    if (!subscription) {
      throw new BadRequestError({
        message: t('common.errors.notFound', { resource: 'Subscription' }),
      });
    }

    const config = subscriptionPlanConfig.getConfig(subscription.planName);
    const maxProperties = config.limits.maxProperties;

    const activePropertiesCount = await this.propertyDAO.countDocuments({
      cuid,
      deletedAt: null,
    });

    // Since cumulative counter includes this archived property, we just check active count
    if (!isWithinLimit(activePropertiesCount, maxProperties)) {
      throw new BadRequestError({
        message: `Cannot unarchive property. Your ${subscription.planName} plan allows ${maxProperties} active properties. You currently have ${activePropertiesCount} active. Please archive another property or upgrade your plan.`,
      });
    }

    // Unarchive the property
    const unarchivedProperty = await this.propertyDAO.updateById(property.id, {
      $set: { deletedAt: null },
    });

    if (!unarchivedProperty) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'unarchive property' }),
      });
    }

    await this.propertyCache.invalidateProperty(cuid, property.id);
    await this.propertyCache.invalidatePropertyLists(cuid);

    return {
      success: true,
      data: unarchivedProperty,
      message: t('common.success.updated', { resource: 'Property' }),
    };
  }

  private async handleUnitChanged(payload: any): Promise<void> {
    try {
      this.log.info(
        {
          propertyId: payload.propertyId,
          propertyPid: payload.propertyPid,
          cuid: payload.cuid,
          changeType: payload.changeType,
          unitId: payload.unitId,
        },
        'Processing unit change event for property occupancy sync'
      );

      // Sync property occupancy status based on current unit data
      await this.propertyDAO.syncPropertyOccupancyWithUnitsEnhanced(
        payload.propertyId,
        payload.userId
      );

      // Invalidate property cache to ensure fresh data on next request
      await this.propertyCache.invalidateProperty(payload.cuid, payload.propertyPid);
      await this.propertyCache.invalidatePropertyLists(payload.cuid);

      this.log.info(
        {
          propertyId: payload.propertyId,
          propertyPid: payload.propertyPid,
          changeType: payload.changeType,
        },
        'Successfully synced property occupancy after unit change'
      );
    } catch (error) {
      this.log.error(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
          propertyId: payload.propertyId,
          propertyPid: payload.propertyPid,
          changeType: payload.changeType,
        },
        'Failed to sync property occupancy after unit change'
      );
    }
  }

  private async handleUnitBatchChanged(payload: any): Promise<void> {
    try {
      this.log.info(
        {
          propertyId: payload.propertyId,
          propertyPid: payload.propertyPid,
          cuid: payload.cuid,
          unitsCreated: payload.unitsCreated,
          unitsFailed: payload.unitsFailed,
        },
        'Processing unit batch change event for property occupancy sync'
      );

      // Only sync if at least one unit was created successfully
      if (payload.unitsCreated > 0) {
        await this.propertyDAO.syncPropertyOccupancyWithUnitsEnhanced(
          payload.propertyId,
          payload.userId
        );
        await this.propertyCache.invalidateProperty(payload.cuid, payload.propertyPid);
        await this.propertyCache.invalidatePropertyLists(payload.cuid);

        this.log.info(
          {
            propertyId: payload.propertyId,
            propertyPid: payload.propertyPid,
            unitsCreated: payload.unitsCreated,
          },
          'Successfully synced property occupancy after batch unit creation'
        );
      } else {
        this.log.info(
          {
            propertyId: payload.propertyId,
            propertyPid: payload.propertyPid,
            unitsFailed: payload.unitsFailed,
          },
          'Skipping property occupancy sync - no units were created successfully'
        );
      }
    } catch (error) {
      this.log.error(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
          propertyId: payload.propertyId,
          propertyPid: payload.propertyPid,
          unitsCreated: payload.unitsCreated,
        },
        'Failed to sync property occupancy after batch unit creation'
      );
    }
  }

  async getUnitInfoForProperty(property: IPropertyDocument): Promise<{
    canAddUnit: boolean;
    maxAllowedUnits: number;
    currentUnits: number;
    availableSpaces: number;
    lastUnitNumber?: string;
    suggestedNextUnitNumber?: string;
    totalUnits: number;
    unitStats: {
      occupied: number;
      vacant: number;
      maintenance: number;
      available: number;
      reserved: number;
      inactive: number;
    };
  }> {
    return this.propertyStatsService.getUnitInfoForProperty(property);
  }

  async calculatePropertyMetrics(
    cuid: string,
    propertyId: string,
    unitInfo: any,
    property: any
  ): Promise<{
    rentAmount: number;
    annualRevenue: number;
    occupancyRate: number;
    monthlyNetIncome: number;
  }> {
    try {
      // Get all active leases for this property
      const leasesResult = await this.leaseDAO.list(
        {
          'property.id': new Types.ObjectId(propertyId),
          cuid,
          status: LeaseStatus.ACTIVE,
          deletedAt: null,
        },
        {},
        true // lean query for performance
      );

      const activeLeases = leasesResult.items || [];

      // Sum rent + pet monthly fee from each active lease
      const monthlyGrossIncome = activeLeases.reduce((sum: number, lease: any) => {
        const rent = lease.fees?.rentAmount || 0;
        const petFee = lease.petPolicy?.monthlyFee || 0;
        return sum + rent + petFee;
      }, 0);

      // Monthly expenses from property-level fees (all stored in cents)
      const monthlyManagementFees = property?.fees?.managementFees || 0;
      const monthlyExpenses = monthlyManagementFees;

      // Net income = gross income minus actual known expenses
      const monthlyNetIncome = Math.max(0, monthlyGrossIncome - monthlyExpenses);

      // Annual revenue = gross monthly × 12 (before expenses)
      const annualRevenue = monthlyGrossIncome * 12;

      // Occupancy rate
      const totalUnits = unitInfo.totalUnits || 1;
      const occupiedUnits = unitInfo.unitStats?.occupied || activeLeases.length;
      const occupancyRate = calcOccupancyRate(occupiedUnits, totalUnits);

      return {
        rentAmount: monthlyGrossIncome,
        annualRevenue,
        occupancyRate,
        monthlyNetIncome,
      };
    } catch (error) {
      this.log.error({ error }, 'Error calculating property metrics');
      return {
        rentAmount: 0,
        annualRevenue: 0,
        occupancyRate: 0,
        monthlyNetIncome: 0,
      };
    }
  }

  async getAssignableUsers(
    cuid: string,
    currentuser: ICurrentUser,
    filters: IAssignableUsersFilter
  ): Promise<ISuccessReturnData<{ items: IAssignableUser[]; pagination?: IPaginateResult }>> {
    try {
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      // Define management roles only (exclude vendor, tenant)
      const managementRoles = ROLE_GROUPS.EMPLOYEE_ROLES;
      const roleFilter = filters.role && filters.role !== 'all' ? [filters.role] : managementRoles;

      // Build aggregation pipeline to get users with profile data
      const pipeline: any[] = [
        {
          $match: {
            cuids: { $elemMatch: { cuid, isConnected: true, roles: { $in: roleFilter } } },
            deletedAt: null,
          },
        },
        {
          $lookup: {
            from: 'profiles',
            localField: '_id',
            foreignField: 'user',
            as: 'profile',
          },
        },
        {
          $unwind: {
            path: '$profile',
            preserveNullAndEmptyArrays: true,
          },
        },
      ];

      // Add department filter if specified
      if (filters.department) {
        pipeline.push({
          $match: {
            'profile.employeeInfo.department': filters.department,
          },
        });
      }

      // Add search filter if specified
      if (filters.search) {
        pipeline.push({
          $match: {
            $or: [
              { email: { $regex: escapeRegExp(filters.search), $options: 'i' } },
              {
                'profile.personalInfo.displayName': {
                  $regex: escapeRegExp(filters.search),
                  $options: 'i',
                },
              },
              {
                'profile.personalInfo.firstName': {
                  $regex: escapeRegExp(filters.search),
                  $options: 'i',
                },
              },
              {
                'profile.personalInfo.lastName': {
                  $regex: escapeRegExp(filters.search),
                  $options: 'i',
                },
              },
            ],
          },
        });
      }

      // Add projection to shape the response
      pipeline.push({
        $project: {
          // uid is what assignment forms send back (managedBy, assignedStaff)
          uid: 1,
          puid: '$profile.puid',
          email: 1,
          displayName: '$profile.personalInfo.displayName',
          // Personal name for assignment pickers; displayName can be a business name
          fullName: {
            $trim: {
              input: {
                $concat: [
                  { $ifNull: ['$profile.personalInfo.firstName', ''] },
                  ' ',
                  { $ifNull: ['$profile.personalInfo.lastName', ''] },
                ],
              },
            },
          },
          role: {
            $arrayElemAt: [
              {
                $filter: {
                  input: '$cuids',
                  cond: { $eq: ['$$this.cuid', cuid] },
                },
              },
              0,
            ],
          },
          employeeInfo: {
            jobTitle: '$profile.employeeInfo.jobTitle',
            employeeId: '$profile.employeeInfo.employeeId',
            department: '$profile.employeeInfo.department',
          },
        },
      });

      // Extract role from the cuid array
      pipeline.push({
        $addFields: {
          role: { $arrayElemAt: ['$role.roles', 0] },
          department: '$employeeInfo.department',
        },
      });

      // Sort for deterministic pagination. Runs after $project, so it must use
      // projected fields — `profile` no longer exists at this stage.
      pipeline.push({ $sort: { fullName: 1, email: 1 } });

      // Execute aggregation with pagination
      const page = filters.page || 1;
      const limit = filters.limit || 100;
      const skip = (page - 1) * limit;

      // Add pagination
      const paginationPipeline = [...pipeline, { $skip: skip }, { $limit: limit }];

      // Execute both count and data queries
      const [users, totalCountResult] = await Promise.all([
        this.userDAO.aggregate(paginationPipeline),
        this.userDAO.aggregate([...pipeline, { $count: 'total' }]),
      ]);

      const total = (totalCountResult[0] as any)?.total || 0;
      const totalPages = calcTotalPages(total, limit);

      const result = {
        items: users as unknown as IAssignableUser[],
        pagination: {
          total,
          page,
          pages: totalPages,
          limit,
          hasMoreResource: page < totalPages,
          perPage: limit,
          totalPages,
          currentPage: page,
        },
      };

      this.log.info(
        {
          cuid,
          count: users.length,
          total,
        },
        'Successfully retrieved assignable users'
      );

      return {
        success: true,
        data: result,
        message: t('common.success.retrieved', { resource: 'Assignable users' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          filters,
          error: error.message,
        },
        'Failed to get assignable users'
      );
      throw error;
    }
  }

  /**
   * Get lease-able properties (available properties only)
   * Optionally fetch available units for properties that support units
   * @param cuid - Client unique identifier
   * @param currentuser - Current user making the request
   * @param fetchUnits - Whether to fetch available units for properties
   * @returns Properties with optional unit information
   */
  async getLeaseableProperties(
    cuid: string,
    currentuser: ICurrentUser,
    fetchUnits: boolean = false
  ): Promise<
    ISuccessReturnData<{
      items: Array<{
        pid: string;
        name: string;
        address: string;
        propertyType: string;
        leasingBlockedReason: PropertyLeasingBlock | null;
        annualRentAllowed: boolean;
        financialInfo?: {
          rentAmount?: number;
          securityDeposit?: number;
          currency?: string;
        };
        units?: Array<{
          puid: string;
          unitNumber: string;
          status: string;
          financialInfo?: {
            rentAmount?: number;
            securityDeposit?: number;
            currency?: string;
          };
        }>;
      }>;
      metadata: {
        totalProperties: number;
        filteredCount: number;
        filteredProperties?: Array<{
          pid: string;
          name: string;
          propertyType: string;
          reason: string;
        }>;
      } | null;
    }>
  > {
    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const cachedResult = await this.propertyCache.getLeaseableProperties(
        cuid,
        currentuser.sub,
        fetchUnits
      );
      if (cachedResult.success && cachedResult.data) {
        this.log.info({ cuid, fetchUnits }, 'Returning leaseable properties from cache');
        return {
          success: true,
          data: {
            items: cachedResult.data,
            metadata: {
              totalProperties: cachedResult.data.length,
              filteredCount: 0,
            },
          },
          message: t('common.success.retrieved', { resource: 'Properties' }),
        };
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        this.log.error({ cuid }, 'Client not found');
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      const filter: QueryFilter<IPropertyDocument> = {
        cuid,
        deletedAt: null,
        operationalStatus: 'available',
        $or: [
          { approvalStatus: PropertyApprovalStatusEnum.APPROVED },
          { approvalStatus: { $exists: false } },
        ],
      };

      const properties = await this.propertyDAO.list(filter, {
        limit: 1000,
        sort: { name: 1 },
        // owner/authorization/verificationGracePeriod are select: false — they feed the
        // leasing check below
        projection:
          '_id pid name address propertyType fees approvalStatus verificationStatus owner authorization verificationGracePeriod',
      });

      if (!properties.items.length) {
        return {
          success: true,
          data: { items: [], metadata: null },
          message: t('common.success.retrieved', { resource: 'Properties' }),
        };
      }

      // Map properties to simplified format and filter multi-unit properties without units
      const leaseableProperties: any[] = [];
      const filteredProperties: Array<{
        pid: string;
        name: string;
        propertyType: string;
        reason: string;
      }> = [];

      for (const property of properties.items) {
        const propertyObj = property.toObject ? property.toObject() : property;
        const isMultiUnit = PropertyTypeManager.supportsMultipleUnits(propertyObj.propertyType);

        // Check if multi-unit property has units
        if (isMultiUnit) {
          const unitsResult = await this.propertyUnitDAO.findAvailableUnits(
            propertyObj._id.toString()
          );

          // Filter out multi-unit properties with no units
          if (!unitsResult.items || unitsResult.items.length === 0) {
            filteredProperties.push({
              pid: propertyObj.pid,
              name: propertyObj.name,
              propertyType: propertyObj.propertyType,
              reason: 'requires_units',
            });
            this.log.debug(
              `Filtered out property ${propertyObj.name} - multi-unit property with no units`
            );
            continue; // Skip this property
          }
        }

        // Build leaseable property object — public ids only; the lease form sends them back
        const result: any = {
          pid: propertyObj.pid,
          name: propertyObj.name,
          address: propertyObj.address?.fullAddress || '',
          propertyType: propertyObj.propertyType,
          // Listed but not selectable in the lease form until resolved (e.g. imported, unverified)
          leasingBlockedReason: getPropertyLeasingBlock(propertyObj),
          // Whether the lease form offers rent paid yearly here (MARKET_RULES)
          annualRentAllowed: allowsAnnualRent(propertyObj.address),
        };

        // Add financial info if available
        if (propertyObj.fees) {
          result.financialInfo = {
            rentAmount: propertyObj.fees.rentAmount,
            securityDeposit: propertyObj.fees.securityDeposit,
            currency: propertyObj.fees.currency || 'USD',
          };
        }

        // Fetch and attach units if requested
        if (fetchUnits && isMultiUnit) {
          const unitsResult = await this.propertyUnitDAO.findAvailableUnits(
            propertyObj._id.toString()
          );

          if (unitsResult.items && unitsResult.items.length > 0) {
            result.units = unitsResult.items.map((unit) => {
              const unitObj = unit.toObject ? unit.toObject() : unit;
              const unitData: any = {
                puid: unitObj.puid,
                unitNumber: unitObj.unitNumber,
                status: unitObj.status,
              };

              // Add unit financial info if available (units can override property fees)
              if (unitObj.fees) {
                unitData.financialInfo = {
                  rentAmount: unitObj.fees.rentAmount,
                  securityDeposit: unitObj.fees.securityDeposit,
                  currency: unitObj.fees.currency || propertyObj.fees?.currency || 'USD',
                };
              } else if (propertyObj.fees) {
                // Use property fees as fallback
                unitData.financialInfo = {
                  rentAmount: propertyObj.fees.rentAmount,
                  securityDeposit: propertyObj.fees.securityDeposit,
                  currency: propertyObj.fees.currency || 'USD',
                };
              }

              return unitData;
            });
          }
        }

        leaseableProperties.push(result);
      }

      // Cache the result (5 minutes TTL)
      await this.propertyCache.cacheLeaseableProperties(
        cuid,
        currentuser.sub,
        fetchUnits,
        leaseableProperties
      );

      this.log.info(
        {
          fetchUnits,
          totalUnits: leaseableProperties.reduce((sum, p) => sum + (p.units?.length || 0), 0),
          filteredCount: filteredProperties.length,
          cached: true,
        },
        `Retrieved ${leaseableProperties.length} lease-able properties for client ${cuid}`
      );

      return {
        success: true,
        data: {
          items: leaseableProperties,
          metadata: {
            totalProperties: properties.items.length,
            filteredCount: filteredProperties.length,
            filteredProperties: filteredProperties.length > 0 ? filteredProperties : undefined,
          },
        },
        message: t('common.success.retrieved', { resource: 'Properties' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          fetchUnits,
          error: error.message,
        },
        'Failed to get lease-able properties'
      );
      throw error;
    }
  }

  async assignStaff(
    ctx: { cuid: string; pid: string; currentuser: ICurrentUser },
    staffUid: string
  ): Promise<ISuccessReturnData> {
    const { cuid, pid } = ctx;

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Property' }),
      });
    }

    const user = await this.userDAO.findFirst({
      uid: staffUid,
      deletedAt: null,
      cuids: { $elemMatch: { cuid, isConnected: true } },
    });
    if (!user) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'User' }),
      });
    }
    const userId = user._id.toString();

    if (property.managedBy?.toString() === userId) {
      throw new BadRequestError({
        message: 'User is already the primary manager of this property',
      });
    }

    if (property.assignedStaff?.some((id) => id.toString() === userId)) {
      throw new BadRequestError({
        message: 'User is already assigned to this property',
      });
    }

    if ((property.assignedStaff?.length || 0) >= MAX_ASSIGNED_STAFF) {
      throw new BadRequestError({
        message: `Cannot assign more than ${MAX_ASSIGNED_STAFF} staff members to a property`,
      });
    }

    const updated = await this.propertyDAO.update(
      { _id: property._id },
      { $addToSet: { assignedStaff: new Types.ObjectId(userId) } }
    );

    return {
      success: true,
      data: updated,
      message: 'Staff member assigned to property',
    };
  }

  async unassignStaff(
    ctx: { cuid: string; pid: string; currentuser: ICurrentUser },
    staffUid: string
  ): Promise<ISuccessReturnData> {
    const { cuid, pid } = ctx;

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Property' }),
      });
    }

    // Not scoped to connected users: staff who left the account must still be removable
    const user = await this.userDAO.findFirst(
      { uid: staffUid, 'cuids.cuid': cuid },
      { projection: '_id' }
    );
    if (!user) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'User' }),
      });
    }

    const updated = await this.propertyDAO.update(
      { _id: property._id },
      { $pull: { assignedStaff: user._id } }
    );

    return {
      success: true,
      data: updated,
      message: 'Staff member removed from property',
    };
  }

  cleanupEventListeners(): void {
    this.log.info(t('property.logging.cleaningUp'));

    this.emitterService.off(EventTypes.UNIT_CREATED, this.onUnitChanged);
    this.emitterService.off(EventTypes.UNIT_UPDATED, this.onUnitChanged);
    this.emitterService.off(EventTypes.UNIT_ARCHIVED, this.onUnitChanged);
    this.emitterService.off(EventTypes.UNIT_UNARCHIVED, this.onUnitChanged);
    this.emitterService.off(EventTypes.UNIT_STATUS_CHANGED, this.onUnitChanged);
    this.emitterService.off(EventTypes.UNIT_BATCH_CREATED, this.onUnitBatchChanged);
    this.emitterService.off(EventTypes.LEASE_ESIGNATURE_COMPLETED, this.onLeaseActivated);
    this.emitterService.off(EventTypes.LEASE_TERMINATED, this.onLeaseTerminated);
    this.emitterService.off(EventTypes.INSPECTION_SCHEDULED, this.onInspectionChanged);
    this.emitterService.off(EventTypes.INSPECTION_SUBMITTED, this.onInspectionChanged);
    this.emitterService.off(EventTypes.INSPECTION_APPROVED, this.onInspectionChanged);
    this.emitterService.off(EventTypes.INSPECTION_REJECTED, this.onInspectionChanged);
    this.emitterService.off(EventTypes.INSPECTION_DISPUTED, this.onInspectionChanged);
    this.emitterService.off(EventTypes.INSPECTION_CANCELLED, this.onInspectionChanged);

    this.log.info(t('property.logging.eventListenersRemoved'));
  }

  async archivePropertyMedia(
    cuid: string,
    pid: string,
    documentId: string
  ): Promise<ISuccessReturnData> {
    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    const docIndex = property.documents?.findIndex((d: any) => d._id?.toString() === documentId);
    if (docIndex === undefined || docIndex === -1) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Document' }) });
    }

    const updated = await this.propertyDAO.update(
      { _id: property._id },
      { $set: { [`documents.${docIndex}.status`]: 'deleted' } }
    );

    if (!updated) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'archive document' }),
      });
    }

    return {
      success: true,
      data: updated,
      message: t('common.success.deleted', { resource: 'Document' }),
    };
  }

  // ─── Cron Jobs ───────────────────────────────────────────────────────────────

  getCronJobs(): ICronJob[] {
    return [
      {
        name: 'property:authorization-expiry-check',
        schedule: '0 7 * * *', // Daily at 7 AM UTC
        handler: this.processExpiringAuthorizations.bind(this),
        service: 'PropertyService',
        enabled: true,
        description:
          'Notify managers when property management authorizations are expiring or expired',
        timeout: 60_000,
      },
    ];
  }

  private async processExpiringAuthorizations(): Promise<void> {
    const now = new Date();
    const warningDate = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000); // 30 days from now

    // Find external/self-owned properties with authorization expiring within 30 days or already expired
    const properties = iterateInPages<IPropertyDocument>(
      this.propertyDAO,
      {
        deletedAt: null,
        'owner.type': { $in: [OwnershipType.EXTERNAL_OWNER, OwnershipType.SELF_OWNED] },
        'authorization.isActive': true,
        'authorization.expiresAt': { $lte: warningDate, $ne: null },
      },
      { projection: 'pid cuid name authorization owner' }
    );

    let processedCount = 0;
    let notifiedCount = 0;
    for await (const property of properties) {
      processedCount++;
      const expiryDate = new Date(property.authorization!.expiresAt!);
      const isExpired = expiryDate < now;
      const daysUntilExpiry = Math.ceil(
        (expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
      );
      // One notice per step for this expiry date: "expired" once, "expiring" at each
      // reminder threshold — not one every day the cron runs
      const reminderStep = AUTHORIZATION_REMINDER_DAYS.find((days) => daysUntilExpiry <= days);
      // No key (and no notice) while the expiry is further off than the longest reminder
      let noticeKey: string | null = null;
      if (isExpired) noticeKey = `expired:${expiryDate.toISOString()}`;
      else if (reminderStep !== undefined) {
        noticeKey = `expiring:${expiryDate.toISOString()}:${reminderStep}`;
      }
      if (
        !noticeKey ||
        (await this.notificationService.hasPropertyAuthorizationNoticeBeenSent(
          property.cuid,
          property.pid,
          noticeKey
        ))
      ) {
        continue;
      }
      notifiedCount++;

      if (isExpired) {
        this.log.warn(
          { pid: property.pid, cuid: property.cuid },
          `Management authorization expired for property ${property.name}`
        );

        await this.notificationService.createNotification(
          property.cuid,
          NotificationTypeEnum.PROPERTY,
          {
            cuid: property.cuid,
            type: NotificationTypeEnum.PROPERTY,
            recipientType: RecipientTypeEnum.ANNOUNCEMENT,
            required: true,
            targetRoles: [ROLES.SUPER_ADMIN],
            priority: NotificationPriorityEnum.HIGH,
            title: `Authorization Expired — ${property.name}`,
            message: `Management authorization for "${property.name}" expired on ${expiryDate.toLocaleDateString()}. Lease creation and rent collection are blocked until renewed.`,
            actionUrl: `/properties/${property.cuid}/${property.pid}/edit`,
            metadata: { pid: property.pid, type: 'authorization_expired', noticeKey },
          }
        );
      } else {
        this.log.info(
          { pid: property.pid, daysUntilExpiry },
          `Management authorization expiring in ${daysUntilExpiry} days for ${property.name}`
        );

        await this.notificationService.createNotification(
          property.cuid,
          NotificationTypeEnum.PROPERTY,
          {
            cuid: property.cuid,
            type: NotificationTypeEnum.PROPERTY,
            recipientType: RecipientTypeEnum.ANNOUNCEMENT,
            required: true,
            targetRoles: [ROLES.SUPER_ADMIN],
            priority: NotificationPriorityEnum.MEDIUM,
            title: `Authorization Expiring — ${property.name}`,
            message: `Management authorization for "${property.name}" expires in ${daysUntilExpiry} day${daysUntilExpiry !== 1 ? 's' : ''}. Renew to avoid disruption to lease and payment operations.`,
            actionUrl: `/properties/${property.cuid}/${property.pid}/edit`,
            metadata: {
              pid: property.pid,
              type: 'authorization_expiring',
              daysUntilExpiry,
              noticeKey,
            },
          }
        );
      }
    }

    this.log.info(
      `Processed ${processedCount} properties for authorization expiry, sent ${notifiedCount} notices`
    );
  }
}
