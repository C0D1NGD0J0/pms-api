import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { QueueFactory } from '@services/queue';
import { MoneyUtils } from '@utils/money.utils';
import { PropertyCache } from '@caching/property.cache';
import { PropertyUnitCsvProcessor } from '@services/csv';
import { LeaseStatus } from '@interfaces/lease.interface';
import { EventTypes } from '@interfaces/events.interface';
import { ICurrentUser } from '@interfaces/user.interface';
import { NotificationService } from '@services/notification';
import { EventEmitterService } from '@services/eventEmitter';
import { PropertyUnitQueue } from '@queues/propertyUnit.queue';
import { ROLE_GROUPS } from '@shared/constants/roles.constants';
import { isWithinLimit, isUnlimited } from '@utils/planLimits.utils';
import { getUnitImportFieldsResponse } from '@services/csv/propertyUnitImportFields';
import { UnitNumberingService } from '@services/unitNumbering/unitNumbering.service';
import { IPropertyFilterQuery, IPropertyDocument } from '@interfaces/property.interface';
import { IPropertyUnitDocument, IPropertyUnit } from '@interfaces/propertyUnit.interface';
import { subscriptionPlanConfig } from '@services/subscription/subscription_plans.config';
import {
  ValidationRequestError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '@shared/customErrors';
import {
  PropertyUnitDAO,
  SubscriptionDAO,
  PropertyDAO,
  ProfileDAO,
  ClientDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';
import {
  ExtractedMediaFile,
  ISuccessReturnData,
  IPaginationQuery,
  ResourceContext,
  IRequestContext,
  UploadResult,
} from '@interfaces/utils.interface';
import {
  PROPERTY_APPROVAL_ROLES,
  HIGH_IMPACT_UNIT_FIELDS,
  OPERATIONAL_UNIT_FIELDS,
  createSafeMongoUpdate,
  convertUserRoleToEnum,
  PROPERTY_STAFF_ROLES,
  getRequestDuration,
  getValueAtPath,
  hasValueAtPath,
  setValueAtPath,
  createLogger,
  megabytes,
} from '@utils/index';

import {
  assertConnectedEmployees,
  resolveConnectedUserIds,
  getUidsByUserId,
} from './propertyHelpers';
import {
  generateUnitPendingChangesPreview,
  validateUnitLeaseImmutableFields,
  currentLeaseForViewer,
} from './propertyUnitHelpers';

const UNIT_MANAGER_NOT_EMPLOYEE_MESSAGE = 'Unit manager must be an active employee of this account';

interface IConstructor {
  unitNumberingService: UnitNumberingService;
  notificationService: NotificationService;
  emitterService: EventEmitterService;
  propertyUnitDAO: PropertyUnitDAO;
  subscriptionDAO: SubscriptionDAO;
  propertyCache: PropertyCache;
  queueFactory: QueueFactory;
  propertyDAO: PropertyDAO;
  profileDAO: ProfileDAO;
  clientDAO: ClientDAO;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

interface BatchUnitData {
  units: IPropertyUnit[];
  cuid: string;
  pid: string;
}

export class PropertyUnitService {
  private readonly log: Logger;
  private readonly clientDAO: ClientDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly userDAO: UserDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly queueFactory: QueueFactory;
  private readonly propertyCache: PropertyCache;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly emitterService: EventEmitterService;
  private readonly notificationService: NotificationService;
  private readonly unitNumberingService: UnitNumberingService;

  constructor({
    clientDAO,
    leaseDAO,
    userDAO,
    profileDAO,
    propertyDAO,
    propertyUnitDAO,
    queueFactory,
    propertyCache,
    emitterService,
    subscriptionDAO,
    notificationService,
    unitNumberingService,
  }: IConstructor) {
    this.clientDAO = clientDAO;
    this.leaseDAO = leaseDAO;
    this.userDAO = userDAO;
    this.profileDAO = profileDAO;
    this.propertyDAO = propertyDAO;
    this.propertyCache = propertyCache;
    this.queueFactory = queueFactory;
    this.emitterService = emitterService;
    this.subscriptionDAO = subscriptionDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.notificationService = notificationService;
    this.unitNumberingService = unitNumberingService;
    this.log = createLogger('PropertyUnitService');
  }

  registerEventListeners(): void {
    this.emitterService.on(
      EventTypes.LEASE_ESIGNATURE_COMPLETED,
      this.handleLeaseActivated.bind(this)
    );

    this.emitterService.on(EventTypes.LEASE_TERMINATED, this.handleLeaseTerminated.bind(this));
  }

  private async handleLeaseActivated(payload: any): Promise<void> {
    try {
      const { leaseId, propertyUnitId, tenantId } = payload;

      if (!propertyUnitId) {
        this.log.info('No propertyUnitId in lease activation - skipping unit update', {
          leaseId,
        });
        return;
      }

      this.log.info('Handling lease activation for property unit', {
        leaseId,
        propertyUnitId,
        tenantId,
      });

      const unit = await this.propertyUnitDAO.findById(propertyUnitId);

      if (!unit) {
        this.log.warn('Property unit not found', { propertyUnitId });
        return;
      }

      if (unit.status === 'occupied' && unit.currentLease?.toString() === leaseId) {
        this.log.info('Property unit already marked as occupied with this lease', {
          propertyUnitId,
          leaseId,
        });
        return;
      }

      await unit.markUnitAsOccupied(leaseId, tenantId);

      this.log.info('Property unit marked as occupied', {
        propertyUnitId,
        leaseId,
      });
    } catch (error) {
      this.log.error('Error handling lease activation for property unit', {
        error: error instanceof Error ? error.message : 'Unknown error',
        payload,
      });
    }
  }

  private async handleLeaseTerminated(payload: any): Promise<void> {
    try {
      const { leaseId, propertyUnitId } = payload;

      if (!propertyUnitId) {
        this.log.info('No propertyUnitId in lease termination - skipping unit update', {
          leaseId,
        });
        return;
      }

      const unit = await this.propertyUnitDAO.findById(propertyUnitId);
      if (!unit) {
        this.log.warn('Property unit not found', { propertyUnitId });
        return;
      }

      // Check if this is the current lease for this unit
      if (unit.currentLease?.toString() !== leaseId) {
        this.log.info('Lease is not the current lease for this unit - skipping update', {
          propertyUnitId,
          leaseId,
          currentLease: unit.currentLease?.toString(),
        });
        return;
      }

      await this.propertyUnitDAO.update(
        { _id: propertyUnitId },
        {
          status: 'available',
          currentLease: null,
          updatedAt: new Date(),
        }
      );

      this.log.info('Property unit marked as available after lease termination', {
        propertyUnitId,
        leaseId,
      });
    } catch (error) {
      this.log.error('Error handling lease termination for property unit', {
        error: error instanceof Error ? error.message : 'Unknown error',
        payload,
      });
    }
  }

  private extractHighImpactUnitChanges(updateData: any): any {
    return this.pickFields(updateData, HIGH_IMPACT_UNIT_FIELDS);
  }

  private extractOperationalUnitChanges(updateData: any): any {
    return this.pickFields(updateData, OPERATIONAL_UNIT_FIELDS);
  }

  private pickFields(source: any, fieldPaths: readonly string[]): any {
    const picked: any = {};
    fieldPaths.forEach((field) => {
      if (hasValueAtPath(source, field)) {
        setValueAtPath(picked, field, getValueAtPath(source, field));
      }
    });
    return picked;
  }

  async addPropertyUnit(cxt: IRequestContext, data: BatchUnitData) {
    const currentuser = cxt.currentuser!;
    const { cuid, pid } = cxt.request.params;
    const start = process.hrtime.bigint();

    if (!pid || !cuid) {
      this.log.error(
        {
          cuid,
          pid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property ID or Client ID is missing, unable to add unit.'
      );
      throw new BadRequestError({ message: t('propertyUnit.errors.unableToAddUnit') });
    }

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      this.log.error(
        {
          cuid,
          pid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property not found, unable to add unit.'
      );
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    await this.resolveUnitManagerUids(cuid, data.units);
    await this.assignUnitManagers(cuid, data.units, property, currentuser.sub);

    if (data.units.length <= 5) {
      return this.createUnitsDirectly(cxt, data, property);
    } else {
      return this.createUnitsViaQueue(cxt, data, currentuser.sub);
    }
  }

  /**
   * A unit's manager must be an employee connected to this client. Units without one
   * inherit the property's manager (falling back to the requesting user).
   */
  private async assignUnitManagers(
    cuid: string,
    units: IPropertyUnit[],
    property: IPropertyDocument,
    currentUserId: string
  ): Promise<void> {
    const requestedManagerIds = [
      ...new Set(units.filter((unit) => unit.managedBy).map((unit) => unit.managedBy.toString())),
    ];
    await this.assertUnitManagersAreEmployees(cuid, requestedManagerIds);

    const defaultManagerId = new Types.ObjectId(property.managedBy?.toString() || currentUserId);
    for (const unit of units) {
      unit.managedBy = unit.managedBy
        ? new Types.ObjectId(unit.managedBy.toString())
        : defaultManagerId;
    }
  }

  /**
   * Units from the form name their manager by user uid; swaps each for the employee's ObjectId,
   * rejecting a uid that is unknown or not an employee of this client.
   */
  private async resolveUnitManagerUids(
    cuid: string,
    units: Array<Partial<Pick<IPropertyUnit, 'managedBy'>>>
  ): Promise<void> {
    const managerUids = units
      .filter((unit) => unit.managedBy)
      .map((unit) => String(unit.managedBy));
    if (managerUids.length === 0) return;

    const idsByUid = await resolveConnectedUserIds(
      this.userDAO,
      cuid,
      managerUids,
      UNIT_MANAGER_NOT_EMPLOYEE_MESSAGE,
      ROLE_GROUPS.EMPLOYEE_ROLES
    );
    for (const unit of units) {
      if (unit.managedBy) unit.managedBy = idsByUid.get(String(unit.managedBy))!;
    }
  }

  private assertUnitManagersAreEmployees(cuid: string, managerIds: string[]): Promise<void> {
    return assertConnectedEmployees(
      this.userDAO,
      cuid,
      managerIds,
      UNIT_MANAGER_NOT_EMPLOYEE_MESSAGE,
      ROLE_GROUPS.EMPLOYEE_ROLES
    );
  }

  /**
   * Business rules every high-impact unit change must pass — run on direct updates and again
   * when an approver applies a staff member's pending changes (the unit, its property or its
   * leases may have changed since the changes were submitted). Normalizes managedBy to an ObjectId.
   */
  private async validateUnitChanges(
    property: IPropertyDocument,
    unit: IPropertyUnitDocument,
    changes: Partial<IPropertyUnit>
  ): Promise<void> {
    const cuid = property.cuid;

    await validateUnitLeaseImmutableFields(unit, cuid, changes, this.leaseDAO);

    if (property.operationalStatus === 'inactive' || property.deletedAt) {
      throw new BadRequestError({
        message: t('propertyUnit.errors.cannotUpdateDueToStatus', {
          status: property.operationalStatus,
        }),
      });
    }

    const validationErrors: Record<string, string[]> = {};
    const addError = (field: string, message: string) => {
      (validationErrors[field] ??= []).push(message);
    };

    const newUnitNumber = changes.unitNumber || unit.unitNumber;
    const newFloor = changes.floor ?? unit.floor ?? 1;
    const unitNumberChanged = newUnitNumber !== unit.unitNumber;
    // floor 0 (ground) and negative floors (basements) are valid, so check for presence
    const floorChanged = changes.floor !== undefined && changes.floor !== unit.floor;

    if (unitNumberChanged || floorChanged) {
      const otherUnitsFilter = {
        propertyId: property._id,
        deletedAt: null,
        _id: { $ne: unit._id },
      };
      const conflictingUnit = unitNumberChanged
        ? await this.propertyUnitDAO.findFirst(
            { ...otherUnitsFilter, unitNumber: newUnitNumber },
            undefined,
            { _id: 1 }
          )
        : null;

      if (conflictingUnit) {
        addError('unitNumber', `Unit number "${newUnitNumber}" already exists`);
      } else {
        const floorValidation = this.unitNumberingService.validateUnitNumberFloorCorrelation(
          newUnitNumber,
          newFloor
        );
        if (!floorValidation.isValid) addError('unitNumber', floorValidation.message);
      }

      if (validationErrors.unitNumber) {
        const floorUnits = await this.propertyUnitDAO.list(
          { ...otherUnitsFilter, floor: newFloor },
          { limit: 1000, projection: 'unitNumber unitType floor' },
          true
        );
        const { nextNumber } = this.unitNumberingService.suggestUnitNumberForFloor(
          newFloor,
          floorUnits.items as any[],
          this.unitNumberingService.detectNumberingPattern(newUnitNumber)
        );
        if (nextNumber) addError('unitNumber', `Suggested unit number: ${nextNumber}`);
      }
    }

    // Leases always bill in the property's currency, so a unit may only switch to it.
    // An unchanged value resent by the edit form is not a change.
    const requestedCurrency = changes.fees?.currency;
    const propertyCurrency = (property.fees as any)?.currency ?? 'USD';
    if (
      requestedCurrency &&
      requestedCurrency !== unit.fees?.currency &&
      requestedCurrency !== propertyCurrency
    ) {
      addError(
        'fees.currency',
        `Unit currency must match the property currency (${propertyCurrency})`
      );
    }

    if (changes.status === 'occupied') {
      if (property.operationalStatus !== 'available') {
        addError(
          'status',
          `Cannot set unit as occupied when property is ${property.operationalStatus}`
        );
      }
      if (!unit.fees?.rentAmount && changes.fees?.rentAmount === undefined) {
        // An owner living in (or using) their own unit pays no rent
        const isOwnerHeld = await this.propertyUnitDAO.findFirst({
          _id: unit._id,
          unitOwner: { $exists: true, $ne: null },
        });
        if (!isOwnerHeld) addError('status', 'Occupied units must have a rental amount');
      }
    }

    if (Object.keys(validationErrors).length > 0) {
      throw new ValidationRequestError({
        message: t('common.errors.validationFailed'),
        errorInfo: validationErrors,
      });
    }

    if (changes.managedBy) {
      const requestedManagerId = changes.managedBy.toString();
      if (requestedManagerId !== unit.managedBy?.toString()) {
        await this.assertUnitManagersAreEmployees(cuid, [requestedManagerId]);
      }
      changes.managedBy = new Types.ObjectId(requestedManagerId);
    }
  }

  async getPropertyUnit(cxt: IRequestContext) {
    const { request, currentuser } = cxt;
    const { cuid, pid, puid: unitId } = request.params;
    const start = process.hrtime.bigint();
    if (!pid || !cuid || !unitId) {
      this.log.error(
        {
          cuid,
          pid,
          unitId,
          url: request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property ID or Client ID or Unit ID is missing, unable to get unit.'
      );
      throw new BadRequestError({ message: t('propertyUnit.errors.unableToGetDetails') });
    }

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      this.log.error(
        {
          cuid,
          pid,
          unitId,
          url: request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property not found, unable to get unit.'
      );
      throw new BadRequestError({
        message: t('common.errors.notFound', { resource: 'Property' }),
      });
    }

    const unit = await this.propertyUnitDAO.getUnitWithDetails(unitId);
    if (!unit || unit.propertyId?.toString() !== property._id?.toString()) {
      this.log.error(
        {
          cuid,
          pid,
          unitId,
          url: request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Unit not found in property.'
      );
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }

    const unitObj = unit.toObject ? unit.toObject() : { ...unit };
    let resolvedLease =
      typeof unitObj.currentLease === 'object' && unitObj.currentLease !== null
        ? unitObj.currentLease
        : null;

    if (!resolvedLease) {
      const activeLease = await this.leaseDAO.findFirst({
        cuid,
        'property.unitId': unit._id,
        status: LeaseStatus.ACTIVE,
        deletedAt: null,
      });
      if (activeLease) {
        resolvedLease = {
          luid: activeLease.luid,
          leaseNumber: activeLease.leaseNumber,
          status: activeLease.status,
          duration: activeLease.duration,
          fees: activeLease.fees,
          tenantId: activeLease.tenantId,
        };
      }
    }

    const pendingChangesPreview = currentuser
      ? generateUnitPendingChangesPreview(unitObj, currentuser)
      : undefined;
    const managerUids = await getUidsByUserId(this.userDAO, [unitObj.managedBy]);

    return {
      data: {
        ...unitObj,
        managedByUid: managerUids.get(String(unitObj.managedBy)) ?? null,
        currentLease: currentLeaseForViewer(resolvedLease, currentuser),
        ...(pendingChangesPreview && { pendingChangesPreview }),
      },
      success: true,
      message: t('common.success.retrieved', { resource: 'Unit' }),
    };
  }

  async getPropertyUnits(cxt: IRequestContext, pagination: IPropertyFilterQuery['pagination']) {
    const { request, currentuser } = cxt;
    const { cuid, pid } = request.params;
    const start = process.hrtime.bigint();
    if (!pid || !cuid) {
      this.log.error(
        {
          cuid,
          pid,
          url: request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property ID or Client ID is missing, unable to get units.'
      );
      throw new BadRequestError({ message: t('propertyUnit.errors.unableToGetUnits') });
    }

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      this.log.error(
        {
          cuid,
          pid,
          url: request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property not found, unable to get units.'
      );
      throw new BadRequestError({
        message: t('common.errors.notFound', { resource: 'Property' }),
      });
    }

    const opts: IPaginationQuery = {
      page: pagination.page,
      sort: pagination.sort,
      sortBy: pagination.sortBy,
      limit: Math.max(1, Math.min(pagination.limit || 10, 100)),
      skip: ((pagination.page || 1) - 1) * (pagination.limit || 10),
    };

    const units = await this.propertyDAO.getPropertyUnits(property.id, opts);

    const unitIds = units.items.map((u: any) => (u.toObject ? u.toObject() : u)._id);
    const activeLeases = unitIds.length
      ? await this.leaseDAO.list(
          {
            cuid,
            'property.unitId': { $in: unitIds },
            status: LeaseStatus.ACTIVE,
            deletedAt: null,
          },
          { limit: unitIds.length }
        )
      : { items: [] };

    const leaseByUnitId = new Map(
      (activeLeases.items ?? []).map((l: any) => [l.property?.unitId?.toString(), l])
    );
    // Edit forms preselect each unit's manager by public uid
    const managerUids = await getUidsByUserId(
      this.userDAO,
      units.items.map((unit: any) => unit.managedBy)
    );

    const enrichedItems = units.items.map((unit: any) => {
      // pendingChanges is only read for the preview; the list response omits it
      const { pendingChanges, ...unitObj } = unit.toObject ? unit.toObject() : { ...unit };
      unitObj.managedByUid = managerUids.get(String(unitObj.managedBy)) ?? null;
      const activeLease = leaseByUnitId.get(unitObj._id.toString());
      if (activeLease && !unitObj.currentLease) {
        unitObj.currentLease = {
          luid: activeLease.luid,
          leaseNumber: activeLease.leaseNumber,
          status: activeLease.status,
          duration: activeLease.duration,
          fees: activeLease.fees,
          tenantId: activeLease.tenantId,
        };
        unitObj.status = 'occupied';
      }
      unitObj.currentLease = currentLeaseForViewer(unitObj.currentLease ?? null, currentuser);
      const pendingChangesPreview = currentuser
        ? generateUnitPendingChangesPreview({ pendingChanges }, currentuser)
        : undefined;
      return pendingChangesPreview ? { ...unitObj, pendingChangesPreview } : unitObj;
    });

    return {
      data: { items: enrichedItems, pagination: units.pagination },
      success: true,
      message: t('common.success.retrieved', { resource: 'Units' }),
    };
  }

  async updatePropertyUnit(cxt: IRequestContext, updateData: Partial<IPropertyUnit>) {
    const currentuser = cxt.currentuser!;
    // Typed in dollars; converted before the unchanged-field check and any pending changes
    if (updateData.fees) {
      updateData.fees = MoneyUtils.parseMoneyInput(updateData.fees);
    }
    const start = process.hrtime.bigint();
    const { cuid, pid, puid: unitId } = cxt.request.params;

    if (!pid || !cuid || !unitId) {
      this.log.error(
        {
          cuid,
          pid,
          unitId,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Missing required parameters'
      );
      throw new BadRequestError({ message: t('propertyUnit.errors.unableToUpdate') });
    }

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      this.log.error(
        {
          cuid,
          pid,
          unitId,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Property not found'
      );
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    const unit = await this.propertyUnitDAO.findFirst({
      puid: unitId,
      deletedAt: null,
      propertyId: property._id,
    });

    if (!unit) {
      this.log.error(
        {
          cuid,
          pid,
          unitId,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Unit not found'
      );
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }

    if (updateData.managedBy) {
      // The edit form resends the current manager's uid; keep it even if they have since left
      const currentManagerUid = unit.managedBy
        ? (await getUidsByUserId(this.userDAO, [unit.managedBy])).get(unit.managedBy.toString())
        : undefined;
      if (currentManagerUid && String(updateData.managedBy) === currentManagerUid) {
        updateData.managedBy = unit.managedBy;
      } else {
        await this.resolveUnitManagerUids(cuid, [updateData]);
      }
    }
    await this.validateUnitChanges(property, unit, updateData);

    // Smart Approval Workflow for Units
    const userRole = currentuser.client.role;
    const userRoleEnum = convertUserRoleToEnum(userRole);

    // Check user authorization
    if (
      !PROPERTY_STAFF_ROLES.includes(userRoleEnum) &&
      !PROPERTY_APPROVAL_ROLES.includes(userRoleEnum)
    ) {
      throw new ForbiddenError({ message: t('common.errors.insufficientPermissions') });
    }

    // Categorize changes into high-impact vs operational
    const highImpactChanges = this.extractHighImpactUnitChanges(updateData);
    const operationalChanges = this.extractOperationalUnitChanges(updateData);

    let updatedUnit: any;
    let message: string = t('common.success.updated', { resource: 'Unit' }); // Initialize with default value

    // 1. Always apply operational changes directly
    if (Object.keys(operationalChanges).length > 0) {
      updatedUnit = await this.propertyUnitDAO.update(
        { puid: unitId, propertyId: property._id },
        {
          $set: {
            ...operationalChanges,
            lastModifiedBy: new Types.ObjectId(currentuser.sub),
          },
        }
      );
    }

    // 2. Handle high-impact changes based on user role
    let submittedForApproval = false;
    if (PROPERTY_STAFF_ROLES.includes(userRoleEnum)) {
      // The edit form resends the whole unit — only real changes wait for approval
      const requestedChanges = this.withoutUnchangedUnitFields(highImpactChanges, unit);
      if (Object.keys(requestedChanges).length > 0) {
        updatedUnit = await this.submitUnitChangesForApproval(
          property,
          unit,
          requestedChanges,
          currentuser
        );
        submittedForApproval = true;
        message = 'Unit changes submitted for approval';
      }
    } else if (
      PROPERTY_APPROVAL_ROLES.includes(userRoleEnum) &&
      Object.keys(highImpactChanges).length > 0
    ) {
      // Admin/Manager: Apply directly with override handling
      const result = await this.applyUnitChangesDirectly(
        property,
        unit,
        highImpactChanges,
        currentuser
      );
      updatedUnit = result.unit;
      message = result.message;
    }

    // Emit events for property occupancy sync — a status waiting for approval is not applied yet
    const appliedStatus = submittedForApproval ? undefined : highImpactChanges.status;
    this.emitUnitChangedEvent(property, unit, appliedStatus, currentuser.sub);

    await this.propertyCache.invalidateProperty(cuid, pid);
    await this.propertyCache.invalidatePropertyLists(cuid);

    return {
      success: true,
      data: updatedUnit || unit,
      message,
    };
  }

  private emitUnitChangedEvent(
    property: IPropertyDocument,
    unit: IPropertyUnitDocument,
    newStatus: string | undefined,
    userId: string
  ): void {
    const basePayload = {
      propertyId: property.id,
      propertyPid: property.pid,
      cuid: property.cuid,
      unitId: unit.puid,
      userId,
    };

    if (newStatus) {
      this.emitterService.emit(EventTypes.UNIT_STATUS_CHANGED, {
        ...basePayload,
        changeType: 'status_changed',
        previousStatus: unit.status,
        newStatus,
      });
    } else {
      this.emitterService.emit(EventTypes.UNIT_UPDATED, {
        ...basePayload,
        changeType: 'updated',
      });
    }
  }

  async updateUnitStatus(cxt: IRequestContext, updateData: any) {
    return this.updatePropertyUnit(cxt, updateData);
  }

  async archiveUnit(cxt: IRequestContext) {
    const currentuser = cxt.currentuser!;
    const { cuid, pid, puid: unitId } = cxt.request.params;

    // Get property info for event emission
    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    // Get the unit by puid
    const unit = await this.propertyUnitDAO.findFirst({
      puid: unitId,
      propertyId: property._id,
      deletedAt: null,
    });

    if (!unit) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }

    // Business Rule: Cannot archive unit with active or pending leases
    // Query LeaseDAO directly instead of relying on unit.currentLease (which can be stale)
    const blockingLeases = await this.leaseDAO.list(
      {
        cuid,
        'property.unitId': unit._id,
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE] },
        deletedAt: null,
      },
      {},
      true
    );

    if (blockingLeases.items.length > 0) {
      throw new ValidationRequestError({
        message: 'Cannot archive unit with active or pending leases',
        errorInfo: {
          unit: [
            `This unit has ${blockingLeases.items.length} active or pending lease(s). Terminate or cancel before archiving.`,
          ],
        },
      });
    }

    const updateData = {
      deletedAt: new Date(),
      lastModifiedBy: new Types.ObjectId(currentuser.sub),
    };

    const result = await this.updatePropertyUnit(cxt, updateData);

    // Emit unit archived event for property occupancy sync
    if (result.success) {
      this.emitterService.emit(EventTypes.UNIT_ARCHIVED, {
        propertyId: property.id,
        propertyPid: pid,
        cuid,
        unitId,
        userId: currentuser.sub,
        changeType: 'archived',
      });
    }

    return result;
  }

  async unarchivePropertyUnit(cxt: IRequestContext): Promise<ISuccessReturnData> {
    const currentuser = cxt.currentuser!;
    const { cuid, pid, puid: unitId } = cxt.request.params;

    if (!cuid || !pid || !unitId) {
      throw new BadRequestError({ message: t('propertyUnit.errors.requiredFieldsMissing') });
    }

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    // Find archived unit by puid
    const unit = await this.propertyUnitDAO.findFirst({
      puid: unitId,
      propertyId: new Types.ObjectId(property.id),
      deletedAt: { $ne: null },
    });

    if (!unit) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Archived unit' }),
      });
    }

    // Check subscription limits
    const subscription = await this.subscriptionDAO.findFirst({ cuid });
    if (!subscription) {
      throw new BadRequestError({
        message: t('common.errors.notFound', { resource: 'Subscription' }),
      });
    }

    const config = subscriptionPlanConfig.getConfig(subscription.planName);
    const maxUnits = config.limits.maxUnits;

    // Count currently active units
    const activeUnitsResult = await this.propertyUnitDAO.list(
      {
        cuid,
        deletedAt: null,
      },
      { limit: 0 }
    );
    const activeUnitsCount = activeUnitsResult.pagination?.total || 0;

    if (!isWithinLimit(activeUnitsCount, maxUnits)) {
      throw new BadRequestError({
        message: `Cannot unarchive unit. Your ${subscription.planName} plan allows ${maxUnits} active units. You currently have ${activeUnitsCount} active. Please archive another unit or upgrade your plan.`,
      });
    }

    // Unarchive the unit
    const updateData = {
      deletedAt: null,
      lastModifiedBy: new Types.ObjectId(currentuser.sub),
    };

    const result = await this.propertyUnitDAO.updateById(unit.id, { $set: updateData });

    if (!result) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'unarchive unit' }),
      });
    }

    // Emit unit unarchived event
    this.emitterService.emit(EventTypes.UNIT_UNARCHIVED, {
      propertyId: property.id,
      propertyPid: pid,
      cuid,
      unitId,
      userId: currentuser.sub,
      changeType: 'unarchived',
    });

    return {
      success: true,
      data: result,
      message: t('common.success.updated', { resource: 'Unit' }),
    };
  }

  /** Appends an inspection record, keeping the unit's inspection history. */
  async setupInspection(cxt: IRequestContext, inspectionData: any) {
    const currentuser = cxt.currentuser!;
    const { cuid, pid, puid: unitId } = cxt.request.params;

    const { property, unit } = await this.findPropertyAndUnit(cxt);
    if (property.operationalStatus === 'inactive') {
      throw new BadRequestError({
        message: t('propertyUnit.errors.cannotUpdateDueToStatus', {
          status: property.operationalStatus,
        }),
      });
    }

    const updatedUnit = await this.propertyUnitDAO.addInspection(
      unit._id.toString(),
      inspectionData,
      currentuser.sub
    );

    this.emitterService.emit(EventTypes.UNIT_UPDATED, {
      propertyId: property.id,
      propertyPid: pid,
      cuid,
      unitId,
      userId: currentuser.sub,
      changeType: 'updated',
    });
    await this.propertyCache.invalidateProperty(cuid, pid);
    await this.propertyCache.invalidatePropertyLists(cuid);

    return {
      success: true,
      data: updatedUnit,
      message: t('common.success.updated', { resource: 'Unit' }),
    };
  }

  /** Adds photos (already uploaded to S3) to the unit's media.photos. */
  async addDocumentToUnit(cxt: IRequestContext, photos: UploadResult[]) {
    const currentuser = cxt.currentuser!;
    const { cuid, pid, puid: unitId } = cxt.request.params;

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    const uploadedBy = new Types.ObjectId(currentuser.sub);
    const updatedUnit = await this.propertyUnitDAO.update(
      { puid: unitId, propertyId: property._id, deletedAt: null },
      {
        $push: {
          'media.photos': {
            $each: photos.map((photo) => ({
              url: photo.url,
              key: photo.key,
              filename: photo.filename,
              uploadedAt: new Date(),
              uploadedBy,
            })),
          },
        },
        $set: { lastModifiedBy: uploadedBy },
      }
    );
    if (!updatedUnit) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }

    this.emitterService.emit(EventTypes.UNIT_UPDATED, {
      propertyId: property.id,
      propertyPid: pid,
      cuid,
      unitId,
      userId: currentuser.sub,
      changeType: 'updated',
    });
    await this.propertyCache.invalidateProperty(cuid, pid);
    await this.propertyCache.invalidatePropertyLists(cuid);

    return {
      success: true,
      data: updatedUnit,
      message: t('common.success.updated', { resource: 'Unit' }),
    };
  }

  async deleteDocumentFromUnit(_cxt: IRequestContext) {
    return {
      success: true,
      message: t('propertyUnit.errors.documentDeletionNotImplemented'),
    };
  }

  private async createUnitsDirectly(
    cxt: IRequestContext,
    data: BatchUnitData,
    property: IPropertyDocument
  ) {
    const currentuser = cxt.currentuser!;
    const { cuid, pid } = cxt.request.params;
    const start = process.hrtime.bigint();

    // Check subscription-level unit limit before property-level check
    const subscription = await this.subscriptionDAO.findFirst({ cuid, deletedAt: null });
    if (subscription) {
      const maxUnits = subscriptionPlanConfig.getConfig(subscription.planName).limits.maxUnits;
      if (!isUnlimited(maxUnits)) {
        const currentUnits = subscription.resourceTracker.unitCount;
        if (currentUnits >= maxUnits) {
          throw new BadRequestError({
            message: `Unit limit reached. Your ${subscription.planName} plan allows ${maxUnits} units. Upgrade to add more.`,
          });
        }
        const remaining = maxUnits - currentUnits;
        if (data.units.length > remaining) {
          throw new BadRequestError({
            message: `Cannot add ${data.units.length} units. Your ${subscription.planName} plan allows ${maxUnits} units (${remaining} remaining). Upgrade to add more.`,
          });
        }
      }
    }

    const session = await this.propertyUnitDAO.startSession();
    const result = await this.propertyUnitDAO.withTransaction(session, async (session) => {
      const canAddUnits = await this.propertyDAO.canAddUnitToProperty(property.id, session);
      if (!canAddUnits.canAdd) {
        this.log.error(
          {
            cuid,
            pid,
            url: cxt.request.url,
            userId: currentuser?.sub,
            requestId: cxt.requestId,
            duration: getRequestDuration(start).durationInMs,
          },
          'Property has reached maximum unit capacity.'
        );
        throw new BadRequestError({
          message: t('propertyUnit.errors.maxCapacityReached'),
        });
      }

      // checks to see if adding the batch would exceed the limit
      if (
        canAddUnits.maxCapacity > 0 &&
        canAddUnits.currentCount + data.units.length > canAddUnits.maxCapacity
      ) {
        this.log.error(
          {
            cuid,
            pid,
            url: cxt.request.url,
            userId: currentuser?.sub,
            requestId: cxt.requestId,
            duration: getRequestDuration(start).durationInMs,
            currentCount: canAddUnits.currentCount,
            maxCapacity: canAddUnits.maxCapacity,
            unitsToAdd: data.units.length,
          },
          'Adding this batch would exceed maximum unit capacity.'
        );
        throw new BadRequestError({
          message: `Cannot add ${data.units.length} units. Property has ${canAddUnits.currentCount}/${canAddUnits.maxCapacity} units (including archived). Adding these units would exceed the limit.`,
        });
      }

      const existingUnits = await this.propertyDAO.getPropertyUnits(
        property.id,
        { limit: 1000, skip: 0, page: 1 },
        session
      );
      const unitFormValues = existingUnits.items.map((u: any) => ({
        unitNumber: u.unitNumber,
        unitType: u.unitType,
        floor: u.floor ?? 1,
      }));

      const createdUnits = [];
      const errors: any = {};

      for (let i = 0; i < data.units.length; i++) {
        const unit = data.units[i];
        try {
          const validation = this.unitNumberingService.validateUnitNumberUpdate(
            unit.unitNumber,
            unit.floor ?? 1,
            unitFormValues
          );

          if (!validation.isValid) {
            const errorMessage = validation.suggestion
              ? `${validation.message}. Suggested: ${validation.suggestion}`
              : validation.message;

            errors[`unit-${i}`] = {
              unitIndex: i,
              unitNumber: unit.unitNumber,
              error: errorMessage,
            };
            continue;
          }

          const newUnitData = {
            ...unit,
            // Typed in dollars, stored in cents like every other amount; billed in the
            // property's currency, which is the account's
            fees: {
              ...MoneyUtils.parseMoneyInput(unit.fees),
              currency: (property.fees as any)?.currency ?? 'USD',
            },
            cuid,
            propertyId: new Types.ObjectId(property.id),
            createdBy: new Types.ObjectId(currentuser.sub),
            lastModifiedBy: new Types.ObjectId(currentuser.sub),
          };

          const createdUnit = await this.propertyUnitDAO.insert(newUnitData, session);
          createdUnits.push(createdUnit);

          unitFormValues.push({
            unitNumber: unit.unitNumber,
            unitType: unit.unitType,
            floor: unit.floor ?? 1,
          });
        } catch (error: any) {
          errors[`unit-${i}`] = {
            unitIndex: i,
            unitNumber: unit.unitNumber,
            error: error.message || 'Failed to create unit',
          };
        }
      }

      if (Object.keys(errors).length > 0) {
        this.log.error('Some units could not be created.', {
          cuid,
          pid,
          error: errors,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        });
      }

      return { createdUnits, errors };
    });

    // Emitted only after the transaction commits: UNIT_BATCH_CREATED bumps the subscription's
    // unit counter, which a rollback (or a transaction retry) would otherwise leave wrong.
    if (result.createdUnits.length > 0) {
      // Emit per-unit creation event for property occupancy sync
      for (const unit of result.createdUnits) {
        this.emitterService.emit(EventTypes.UNIT_CREATED, {
          propertyId: property.id,
          propertyPid: pid,
          cuid,
          unitId: unit.puid,
          userId: currentuser.sub,
          changeType: 'created',
        });
      }

      // Emit batch unit creation event
      this.emitterService.emit(EventTypes.UNIT_BATCH_CREATED, {
        propertyId: property.id,
        propertyPid: pid,
        cuid,
        userId: currentuser.sub,
        unitsCreated: result.createdUnits.length,
        unitsFailed: Object.keys(result.errors).length,
      });
    }

    await this.propertyCache.invalidateProperty(cuid, pid);
    const errorsArray = Object.keys(result.errors);

    if (result.createdUnits.length === 0 && errorsArray.length > 0) {
      const errorInfo: Record<string, string[]> = {};
      for (const unitError of Object.values<any>(result.errors)) {
        errorInfo[`units.${unitError.unitIndex}.unitNumber`] = [
          `Unit ${unitError.unitNumber}: ${unitError.error}`,
        ];
      }
      throw new ValidationRequestError({
        message: `No units were created — all ${errorsArray.length} failed`,
        errorInfo,
      });
    }

    return {
      success: true,
      data: result.createdUnits,
      errors: result.errors,
      message:
        errorsArray.length > 0
          ? `${result.createdUnits.length} units created successfully, ${errorsArray.length} failed`
          : `All ${result.createdUnits.length} units created successfully`,
      maxAllowedUnits: data.units.length,
    };
  }

  private async createUnitsViaQueue(cxt: IRequestContext, data: BatchUnitData, userId: string) {
    // route params were authorized and the property was resolved from them; the body's
    // pid/cuid are only existence-checked, so never let them pick the target property
    const { cuid, pid } = cxt.request.params;
    const propertyUnitQueue = this.queueFactory.getQueue('propertyUnitQueue') as PropertyUnitQueue;
    const job = await propertyUnitQueue.addUnitBatchCreationJob({
      units: data.units,
      pid,
      cuid,
      userId: userId,
      requestId: cxt.requestId,
    });

    return {
      success: true,
      // The UI matches this against the job's 'job-notification' to show the outcome
      data: { jobId: job.id.toString() },
      message: t('propertyUnit.success.jobQueued'),
    };
  }

  getCsvImportFields() {
    return getUnitImportFieldsResponse();
  }

  getCsvTemplate(): string {
    return new PropertyUnitCsvProcessor().generateTemplateCsv();
  }

  async validateUnitsCsv(
    cxt: IRequestContext,
    csvFile: ExtractedMediaFile,
    columnMapping?: Record<string, string>
  ) {
    const currentuser = cxt.currentuser!;
    const { cuid, pid } = cxt.request.params;
    const start = process.hrtime.bigint();

    if (!csvFile) {
      throw new BadRequestError({ message: t('propertyUnit.errors.noCsvUploaded') });
    }

    if (csvFile.fileSize > megabytes(10)) {
      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
      throw new BadRequestError({ message: t('propertyUnit.errors.fileTooLarge') });
    }

    // Validate property exists
    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    const csvProcessor = new PropertyUnitCsvProcessor();

    try {
      const validationResult = await csvProcessor.validateCsv(csvFile.path, {
        userId: currentuser.sub,
        cuid,
        pid: property.id,
        columnMapping,
      });

      // Clean up the file after processing
      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);

      // Finished counts in the same shape a CSV job notification carries, so the upload modal
      // shows them straight from the response
      const errors = validationResult.errors ?? [];
      return {
        success: true,
        data: {
          totalRows: validationResult.totalRows,
          validCount: validationResult.validUnits.length,
          errorCount: errors.length,
          errors,
        },
        message: t('propertyUnit.success.csvValidated'),
      };
    } catch (error: any) {
      this.log.error('CSV validation failed', {
        cuid,
        pid,
        error: error.message,
        url: cxt.request.url,
        userId: currentuser?.sub,
        requestId: cxt.requestId,
        duration: getRequestDuration(start).durationInMs,
      });

      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
      throw new BadRequestError({
        message: error.message || t('propertyUnit.errors.csvValidationFailed'),
      });
    }
  }

  async importUnitsFromCsv(
    cxt: IRequestContext,
    csvFile: ExtractedMediaFile,
    columnMapping?: Record<string, string>
  ) {
    const currentuser = cxt.currentuser!;
    const { cuid, pid } = cxt.request.params;
    const start = process.hrtime.bigint();

    if (!csvFile) {
      throw new BadRequestError({ message: t('propertyUnit.errors.noCsvUploaded') });
    }

    if (csvFile.fileSize > megabytes(10)) {
      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
      throw new BadRequestError({ message: t('propertyUnit.errors.fileTooLarge') });
    }

    // Validate property exists
    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    // Pre-check: reject immediately if already at subscription unit limit
    const subscription = await this.subscriptionDAO.findFirst({ cuid, deletedAt: null });
    if (subscription) {
      const maxUnits = subscriptionPlanConfig.getConfig(subscription.planName).limits.maxUnits;
      if (!isWithinLimit(subscription.resourceTracker.unitCount, maxUnits)) {
        this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
        throw new BadRequestError({
          message: `Unit limit reached. Your ${subscription.planName} plan allows ${maxUnits} units. Upgrade to add more.`,
        });
      }
    }

    const csvProcessor = new PropertyUnitCsvProcessor();

    try {
      const validationResult = await csvProcessor.validateCsv(csvFile.path, {
        userId: currentuser.sub,
        cuid,
        pid: property.id,
        columnMapping,
      });

      if (validationResult.errors && validationResult.errors.length > 0) {
        this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
        return {
          success: false,
          data: {
            totalRows: validationResult.totalRows,
            createdCount: 0,
            errorCount: validationResult.errors.length,
            errors: validationResult.errors,
          },
          message: t('propertyUnit.errors.csvValidationFailed'),
        };
      }

      // Create units using the existing batch creation logic
      const batchData: BatchUnitData = {
        units: validationResult.validUnits,
        cuid,
        pid,
      };

      // Same manager rules as the units form: a listed manager must be an employee, otherwise
      // the property's manager (or the importer). managedBy is required by the model.
      await this.assignUnitManagers(cuid, batchData.units, property, currentuser.sub);
      const result = await this.createUnitsDirectly(cxt, batchData, property);

      // Clean up the file after processing
      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);

      // createUnitsDirectly throws when nothing was created; otherwise its message has the real
      // created/failed counts instead of a blanket "imported successfully".
      // Rows reach createUnitsDirectly in file order, so a unit's index gives its row number
      const rowErrors = Object.values<{ unitIndex: number; error: string }>(result.errors).map(
        (unitError) => ({
          rowNumber: unitError.unitIndex + 1,
          errors: [{ field: 'unitNumber', error: unitError.error }],
        })
      );
      return {
        success: true,
        data: {
          totalRows: validationResult.totalRows,
          createdCount: result.data.length,
          errorCount: rowErrors.length,
          errors: rowErrors,
        },
        message: result.message,
      };
    } catch (error: any) {
      this.log.error('CSV import failed', {
        cuid,
        pid,
        error: error.message,
        url: cxt.request.url,
        userId: currentuser?.sub,
        requestId: cxt.requestId,
        duration: getRequestDuration(start).durationInMs,
      });

      this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
      throw new BadRequestError({
        message: error.message || t('propertyUnit.errors.csvImportFailed'),
      });
    }
  }

  /**
   * Drops high-impact fields whose submitted value equals the stored one. Staff edit forms resend
   * the whole unit, so only what actually changed is held for approval.
   */
  private withoutUnchangedUnitFields(changes: any, unit: IPropertyUnitDocument): any {
    const requestedChanges: any = {};
    HIGH_IMPACT_UNIT_FIELDS.forEach((field) => {
      if (!hasValueAtPath(changes, field)) return;
      const requestedValue = getValueAtPath(changes, field);
      const currentValue = getValueAtPath(unit, field);
      const isUnchanged =
        currentValue !== undefined &&
        currentValue !== null &&
        String(requestedValue) === String(currentValue);
      if (!isUnchanged) {
        setValueAtPath(requestedChanges, field, requestedValue);
      }
    });
    return requestedChanges;
  }

  /**
   * Submit unit changes for approval (staff workflow)
   */
  private async submitUnitChangesForApproval(
    property: IPropertyDocument,
    unit: IPropertyUnitDocument,
    highImpactChanges: any,
    currentuser: ICurrentUser
  ): Promise<any> {
    // Another staff member's pending changes lock the unit until they are approved or rejected
    if (unit.pendingChanges) {
      const lockedByUserId = unit.pendingChanges.updatedBy?.toString();
      if (lockedByUserId && lockedByUserId !== currentuser.sub) {
        throw new BadRequestError({
          message: `Unit is locked for editing - ${unit.pendingChanges.displayName} has pending changes.`,
        });
      }
    }

    const updatedUnit = await this.propertyUnitDAO.update(
      { _id: new Types.ObjectId(unit._id), deletedAt: null },
      {
        $set: {
          pendingChanges: {
            ...highImpactChanges,
            updatedBy: new Types.ObjectId(currentuser.sub),
            updatedAt: new Date(),
            displayName: currentuser.fullname || currentuser.displayName,
          },
          approvalStatus: 'pending',
          lastModifiedBy: new Types.ObjectId(currentuser.sub),
        },
      }
    );

    if (!updatedUnit) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'submit unit changes' }),
      });
    }

    this.safeNotify(`unit ${unit.puid} approval request`, () =>
      this.notificationService.notifyApprovalNeeded(
        {
          resourceId: property.id,
          resourceUid: property.pid,
          resourceName: this.getUnitDisplayName(property, unit),
        },
        currentuser.sub,
        currentuser.fullname || currentuser.displayName,
        property.cuid,
        ResourceContext.PROPERTY,
        {
          address: property.address?.fullAddress,
          puid: unit.puid,
          unitNumber: unit.unitNumber,
          changes: Object.keys(createSafeMongoUpdate(highImpactChanges)),
        }
      )
    );

    return updatedUnit;
  }

  /**
   * Apply unit changes directly (admin/manager workflow)
   */
  private async applyUnitChangesDirectly(
    property: IPropertyDocument,
    unit: IPropertyUnitDocument,
    highImpactChanges: any,
    currentuser: ICurrentUser
  ): Promise<{ unit: any; message: string }> {
    const pendingChanges = unit.pendingChanges;
    // An approver's direct edit overrides (and discards) a staff member's pending changes
    const overrideMessage = pendingChanges
      ? ` (overriding pending changes from ${pendingChanges.displayName})`
      : '';

    const safeUpdateData = createSafeMongoUpdate(highImpactChanges);
    const updateQuery = {
      $set: {
        ...safeUpdateData,
        approvalStatus: 'approved',
        pendingChanges: null,
        lastModifiedBy: new Types.ObjectId(currentuser.sub),
        updatedAt: new Date(),
      },
      $push: {
        approvalDetails: {
          action: pendingChanges ? 'overridden' : 'updated',
          actor: new Types.ObjectId(currentuser.sub),
          timestamp: new Date(),
          ...(overrideMessage && { notes: `Direct update${overrideMessage}` }),
        },
      },
    };

    const updatedUnit = await this.propertyUnitDAO.updateById(unit._id.toString(), updateQuery);

    const originalRequesterId = pendingChanges?.updatedBy?.toString();
    if (originalRequesterId) {
      this.safeNotify(`unit ${unit.puid} override`, () =>
        this.notificationService.notifyPendingChangesOverridden(
          property.pid,
          this.getUnitDisplayName(property, unit),
          currentuser.sub,
          currentuser.displayName,
          originalRequesterId,
          property.cuid,
          {
            address: property.address?.fullAddress,
            overriddenAt: new Date(),
            overrideReason: 'Direct admin update with higher priority',
          }
        )
      );
    }

    const message = pendingChanges
      ? `Unit updated successfully${overrideMessage}`
      : 'Unit updated successfully';

    return { unit: updatedUnit, message };
  }

  /**
   * Approve a staff member's pending high-impact unit changes and apply them. The changes are
   * re-validated with the same rules as a direct update before they are applied.
   */
  async approveUnitChanges(cxt: IRequestContext, notes?: string): Promise<ISuccessReturnData> {
    const currentuser = cxt.currentuser!;
    const { property, unit } = await this.getUnitForReview(cxt);
    const pendingChanges = unit.pendingChanges!;
    const { updatedBy, updatedAt, displayName: _displayName, ...requestedChanges } = pendingChanges;

    await this.validateUnitChanges(property, unit, requestedChanges);

    const changedFields = Object.keys(createSafeMongoUpdate(requestedChanges));
    // Matching on the submission time keeps a resubmission made meanwhile from being applied unseen
    const updatedUnit = await this.propertyUnitDAO.update(
      { _id: unit._id, deletedAt: null, 'pendingChanges.updatedAt': updatedAt },
      {
        $set: {
          ...createSafeMongoUpdate(requestedChanges),
          approvalStatus: 'approved',
          pendingChanges: null,
          lastModifiedBy: new Types.ObjectId(currentuser.sub),
        },
        $push: {
          approvalDetails: {
            action: 'approved',
            actor: new Types.ObjectId(currentuser.sub),
            timestamp: new Date(),
            ...(notes && { notes }),
            metadata: { requestedBy: updatedBy, changedFields },
          },
        },
      }
    );

    if (!updatedUnit) {
      throw new BadRequestError({ message: t('propertyUnit.errors.pendingChangesModified') });
    }

    this.emitUnitChangedEvent(property, unit, requestedChanges.status, currentuser.sub);
    await this.propertyCache.invalidateProperty(property.cuid, property.pid);
    await this.propertyCache.invalidatePropertyLists(property.cuid);

    this.log.info('Unit changes approved', {
      puid: unit.puid,
      approvedBy: currentuser.sub,
      changedFields,
    });

    this.notifyUnitApprovalDecision(property, unit, currentuser, 'approved', updatedBy, notes);

    return {
      success: true,
      data: updatedUnit,
      message: t('propertyUnit.success.changesApproved'),
    };
  }

  /**
   * Reject a staff member's pending unit changes. The unit keeps its current (approved) data.
   */
  async rejectUnitChanges(cxt: IRequestContext, reason: string): Promise<ISuccessReturnData> {
    const currentuser = cxt.currentuser!;
    const { property, unit } = await this.getUnitForReview(cxt);
    const pendingChanges = unit.pendingChanges!;

    const updatedUnit = await this.propertyUnitDAO.update(
      { _id: unit._id, deletedAt: null, 'pendingChanges.updatedAt': pendingChanges.updatedAt },
      {
        $set: {
          approvalStatus: 'approved',
          pendingChanges: null,
          lastModifiedBy: new Types.ObjectId(currentuser.sub),
        },
        $push: {
          approvalDetails: {
            action: 'rejected',
            actor: new Types.ObjectId(currentuser.sub),
            timestamp: new Date(),
            rejectionReason: reason,
            metadata: {
              requestedBy: pendingChanges.updatedBy,
              changedFields: Object.keys(
                createSafeMongoUpdate(this.extractHighImpactUnitChanges(pendingChanges))
              ),
            },
          },
        },
      }
    );

    if (!updatedUnit) {
      throw new BadRequestError({ message: t('propertyUnit.errors.pendingChangesModified') });
    }

    await this.propertyCache.invalidateProperty(property.cuid, property.pid);
    await this.propertyCache.invalidatePropertyLists(property.cuid);

    this.log.info('Unit changes rejected', {
      puid: unit.puid,
      rejectedBy: currentuser.sub,
      reason,
    });

    this.notifyUnitApprovalDecision(
      property,
      unit,
      currentuser,
      'rejected',
      pendingChanges.updatedBy,
      reason
    );

    return {
      success: true,
      data: updatedUnit,
      message: t('propertyUnit.success.changesRejected'),
    };
  }

  private async getUnitForReview(
    cxt: IRequestContext
  ): Promise<{ property: IPropertyDocument; unit: IPropertyUnitDocument }> {
    const { property, unit } = await this.findPropertyAndUnit(cxt);
    if (!unit.pendingChanges) {
      throw new BadRequestError({ message: t('propertyUnit.errors.noPendingChanges') });
    }
    return { property, unit };
  }

  private async findPropertyAndUnit(
    cxt: IRequestContext
  ): Promise<{ property: IPropertyDocument; unit: IPropertyUnitDocument }> {
    const { cuid, pid, puid } = cxt.request.params;

    const property = await this.propertyDAO.findFirst({ pid, cuid, deletedAt: null });
    if (!property) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }

    const unit = await this.propertyUnitDAO.findFirst({
      puid,
      propertyId: property._id,
      deletedAt: null,
    });
    if (!unit) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Unit' }) });
    }

    return { property, unit };
  }

  private notifyUnitApprovalDecision(
    property: IPropertyDocument,
    unit: IPropertyUnitDocument,
    currentuser: ICurrentUser,
    decision: 'approved' | 'rejected',
    requesterId: Types.ObjectId | string | undefined,
    reason?: string
  ): void {
    if (!requesterId) return;

    this.safeNotify(`unit ${unit.puid} ${decision}`, () =>
      this.notificationService.notifyApprovalDecision(
        {
          resourceId: property.id,
          resourceUid: property.pid,
          resourceName: this.getUnitDisplayName(property, unit),
        },
        currentuser.sub,
        property.cuid,
        decision,
        requesterId.toString(),
        reason,
        {
          address: property.address?.fullAddress,
          puid: unit.puid,
          unitNumber: unit.unitNumber,
          hadPendingChanges: true,
        }
      )
    );
  }

  private safeNotify(label: string, send: () => Promise<unknown>): void {
    send().catch((error) => {
      this.log.error(`Failed to send ${label} notification`, {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    });
  }

  private getUnitDisplayName(property: IPropertyDocument, unit: IPropertyUnitDocument): string {
    return `${property.name || 'Property'} - Unit ${unit.unitNumber}`;
  }
}
