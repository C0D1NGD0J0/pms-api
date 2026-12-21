import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { envVariables } from '@shared/config';
import { QueueFactory } from '@services/queue';
import { UserCache } from '@caching/user.cache';
import { EmailQueue, UserQueue } from '@queues/index';
import { S3Service } from '@services/fileUpload/awsS3';
import { IVendor } from '@interfaces/vendor.interface';
import { LeaseStatus } from '@interfaces/lease.interface';
import { IAnnouncementTargeting } from '@dao/notificationDAO';
import { IFindOptions } from '@dao/interfaces/baseDAO.interface';
import { PaymentRecordType } from '@interfaces/payments.interface';
import { InspectionStatus } from '@interfaces/inspection.interface';
import { EventEmitterService, VendorService } from '@services/index';
import { ICronProvider, ICronJob } from '@interfaces/cron.interface';
import { SHORT_UID_REGEX } from '@shared/validations/UtilsValidation';
import { IClientUserConnections } from '@interfaces/client.interface';
import { IUserFilterOptions } from '@dao/interfaces/userDAO.interface';
import { resolveConnectedUserId } from '@services/property/propertyHelpers';
import { PermissionService } from '@services/permission/permission.service';
import { LeaseExpiredPayload, IProfileDocument, EventTypes } from '@interfaces/index';
import { IUserRoleType, ROLE_GROUPS, IUserRole, ROLES } from '@shared/constants/roles.constants';
import {
  BadRequestError,
  ForbiddenError,
  ConflictError,
  NotFoundError,
} from '@shared/customErrors/index';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  getDisabledCategories,
} from '@services/notification/notificationPolicy';
import {
  ISuccessReturnData,
  PermissionResource,
  PermissionAction,
  IRequestContext,
  IPaginateResult,
  MailType,
} from '@interfaces/utils.interface';
import {
  UNACTIVATED_SIGNUP_BATCH_SIZE,
  UNACTIVATED_SIGNUP_DAYS,
  calcDaysElapsed,
  iterateInPages,
  hashGenerator,
  createLogger,
  hashToken,
  JOB_NAME,
  daysInMs,
} from '@utils/index';
import {
  MaintenanceRequestDAO,
  PaymentProcessorDAO,
  SubscriptionDAO,
  PropertyUnitDAO,
  InspectionDAO,
  PropertyDAO,
  ProfileDAO,
  PaymentDAO,
  ClientDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';
import {
  IUserPopulatedDocument,
  FilteredUserTableData,
  ITenantFilterOptions,
  IUserDetailResponse,
  IEmployeeDetailInfo,
  IVendorDetailInfo,
  ITenantDetailInfo,
  IPaginatedResult,
  IUserProperty,
  IUserDocument,
  ICurrentUser,
  IUserStats,
} from '@interfaces/user.interface';

const EMAIL_CHANGE_TTL_HOURS = 24;
const OBJECT_ID_HEX_REGEX = /^[0-9a-f]{24}$/i;
const SUPERVISOR_NOT_EMPLOYEE_MESSAGE = 'Supervisor must be an active employee of this account';

export interface IEmailChangeStatus {
  pendingEmail: string | null;
  expiresAt: Date | null;
  email: string;
  uid: string;
}

interface IConstructor {
  maintenanceRequestDAO: MaintenanceRequestDAO;
  paymentProcessorDAO: PaymentProcessorDAO;
  permissionService: PermissionService;
  emitterService: EventEmitterService;
  subscriptionDAO: SubscriptionDAO;
  propertyUnitDAO: PropertyUnitDAO;
  inspectionDAO: InspectionDAO;
  vendorService: VendorService;
  queueFactory: QueueFactory;
  propertyDAO: PropertyDAO;
  profileDAO: ProfileDAO;
  paymentDAO: PaymentDAO;
  s3Service: S3Service;
  clientDAO: ClientDAO;
  userCache: UserCache;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

export class UserService implements ICronProvider {
  private readonly log: Logger;
  private readonly userDAO: UserDAO;
  private readonly clientDAO: ClientDAO;
  private readonly userCache: UserCache;
  private readonly profileDAO: ProfileDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly paymentDAO: PaymentDAO;
  private readonly maintenanceRequestDAO: MaintenanceRequestDAO;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly inspectionDAO: InspectionDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly vendorService: VendorService;
  private readonly emitterService: EventEmitterService;
  private readonly permissionService: PermissionService;
  private readonly queueFactory: QueueFactory;
  private readonly s3Service: S3Service;

  constructor({
    s3Service,
    userDAO,
    userCache,
    clientDAO,
    profileDAO,
    propertyDAO,
    leaseDAO,
    paymentDAO,
    maintenanceRequestDAO,
    paymentProcessorDAO,
    subscriptionDAO,
    propertyUnitDAO,
    inspectionDAO,
    vendorService,
    emitterService,
    permissionService,
    queueFactory,
  }: IConstructor) {
    this.s3Service = s3Service;
    this.userDAO = userDAO;
    this.leaseDAO = leaseDAO;
    this.paymentDAO = paymentDAO;
    this.maintenanceRequestDAO = maintenanceRequestDAO;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.subscriptionDAO = subscriptionDAO;
    this.inspectionDAO = inspectionDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.userCache = userCache;
    this.clientDAO = clientDAO;
    this.profileDAO = profileDAO;
    this.propertyDAO = propertyDAO;
    this.vendorService = vendorService;
    this.emitterService = emitterService;
    this.log = createLogger('UserService');
    this.permissionService = permissionService;
    this.queueFactory = queueFactory;
  }

  getCronJobs(): ICronJob[] {
    return [
      {
        name: 'user:auto-deactivate-stale-tenants',
        schedule: '15 3 * * *', // 3:15 AM UTC — overnight batch
        handler: this.autoDeactivateStaleTenants.bind(this),
        service: 'UserService',
        enabled: true,
        description: 'Force-deactivate tenants in pendingDeactivation state for 30+ days',
        timeout: 120_000,
      },
      {
        name: 'user:delete-unactivated-signups',
        schedule: '45 3 * * *', // 3:45 AM UTC — after the stale-tenant job
        handler: this.deleteUnactivatedSignups.bind(this),
        service: 'UserService',
        enabled: true,
        description: `Remove signups never activated within ${UNACTIVATED_SIGNUP_DAYS} days`,
        timeout: 120_000,
      },
    ];
  }

  private async fetchAndValidateUser(
    uid: string,
    currentuser: ICurrentUser
  ): Promise<IUserPopulatedDocument> {
    const user = (await this.userDAO.getUserByUId(uid, {
      populate: [
        {
          path: 'profile',
          select: 'personalInfo employeeInfo vendorInfo contactInfo preferences',
        },
      ],
    })) as IUserPopulatedDocument | null;

    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    // Users can always read their own record regardless of connection status
    if (user._id.toString() === currentuser.sub) {
      return user;
    }

    const targetUser = {
      _id: user._id,
      uid: user.uid,
      activecuid: user.activecuid,
      cuids: user.cuids,
      profile: user.profile,
    };

    const access = await this.permissionService.getResourceAccess(
      currentuser,
      PermissionResource.USER,
      targetUser
    );
    if (!access.canRead) {
      throw new ForbiddenError({
        message: t('common.errors.insufficientPermissions', {
          action: 'view',
          resource: 'user',
        }),
      });
    }

    return user;
  }

  /** The bucket is private: swap stored avatar urls for short-lived signed links, in place. */
  private async signAvatars(avatars: unknown[]): Promise<void> {
    const withKeys = avatars.filter(
      (avatar): avatar is { url: string; key: string } => !!(avatar as { key?: string })?.key
    );
    if (withKeys.length) await this.s3Service.signFileUrls(withKeys);
  }

  private async checkUserDetailCache(
    clientId: string,
    uid: string
  ): Promise<ISuccessReturnData<IUserDetailResponse> | null> {
    const cachedData = await this.userCache.getUserDetail(clientId, uid);
    if (cachedData.success && cachedData.data) {
      this.log.info({ clientId, uid }, 'User detail retrieved from cache');
      return {
        success: true,
        data: cachedData.data,
        message: t('common.success.retrieved', { resource: 'User information' }),
      };
    }
    return null;
  }

  private async buildAndCacheUserDetail(
    user: IUserPopulatedDocument,
    clientId: string,
    uid: string
  ): Promise<IUserDetailResponse> {
    const clientConnection = user.cuids?.find((c: any) => c.cuid === clientId);
    if (!clientConnection || !clientConnection.isConnected) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const client = await this.clientDAO.getClientByCuid(clientId);
    if (!client) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const userDetail = await this.buildUserDetailData(user, clientConnection, clientId, client);
    await this.userCache.cacheUserDetail(clientId, uid, userDetail);
    this.log.info({ clientId, uid }, 'User detail cached');

    return userDetail;
  }

  async getClientUserInfo(
    cuid: string,
    uid: string,
    currentuser: ICurrentUser
  ): Promise<ISuccessReturnData<IUserDetailResponse>> {
    try {
      const user = await this.fetchAndValidateUser(uid, currentuser);

      const _cachedResult = await this.checkUserDetailCache(cuid, uid);
      if (_cachedResult) {
        await this.signAvatars([_cachedResult.data.profile?.avatar]);
        return _cachedResult;
      }

      const userDetail = await this.buildAndCacheUserDetail(user, cuid, uid);
      // Signed after caching: the cache keeps the stored url, each response gets a fresh link
      await this.signAvatars([userDetail.profile?.avatar]);

      return {
        success: true,
        data: userDetail,
        message: t('common.success.retrieved', { resource: 'User information' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          uid,
          error: error.message || error,
        },
        'Error getting client user'
      );
      throw error;
    }
  }

  async getUsersByRole(
    cxt: IRequestContext,
    role: IUserRoleType
  ): Promise<ISuccessReturnData<{ users: any[] }>> {
    const currentuser = cxt.currentuser!;
    const clientId = cxt.request.params.cuid || currentuser.client.cuid;

    if (!Object.values(IUserRole).includes(role as IUserRole)) {
      throw new BadRequestError({ message: t('client.errors.invalidRole') });
    }

    // Use the getFilteredUsers method with role filter
    const result = await this.getFilteredUsers(
      clientId,
      { role },
      {
        limit: 100,
        skip: 0,
        populate: [{ path: 'profile', select: 'personalInfo vendorInfo clientRoleInfo' }],
      }
    );

    return {
      success: true,
      data: { users: result.data.items },
      message: t('common.success.retrieved', { resource: 'Users' }),
    };
  }

  /**
   * Get users filtered by type (employee, tenant, vendor) and other criteria
   * This method powers the unified API endpoint that supports querying users by different types
   *
   * @param cuid - Client ID to fetch users for
   * @param currentUser - Current authenticated user
   * @param filterOptions - Options to filter users by (type, role, department, status, search)
   * @param paginationOpts - Pagination options
   * @returns A promise that resolves to filtered users with pagination info
   */
  async getFilteredUsers(
    cuid: string,
    filterOptions: IUserFilterOptions,
    paginationOpts: IFindOptions
  ): Promise<ISuccessReturnData<{ items: FilteredUserTableData[]; pagination: IPaginateResult }>> {
    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      if (filterOptions.role && typeof filterOptions.role === 'string') {
        filterOptions.role = [filterOptions.role as IUserRoleType];
      }

      // const cachedResult = await this.userCache.getFilteredUsers(
      //   cuid,
      //   filterOptions,
      //   paginationOpts
      // );
      // if (cachedResult.success && cachedResult.data) {
      //   return {
      //     success: true,
      //     data: {
      //       items: cachedResult.data.items,
      //       pagination: cachedResult.data.pagination,
      //     },
      //     message: t('common.success.retrieved', { resource: 'Users' }),
      //   };
      // }

      const result = await this.userDAO.getUsersByFilteredType(cuid, filterOptions, paginationOpts);
      const users: FilteredUserTableData[] = await Promise.all(
        result.items.map(async (user: any) => {
          const clientConnection = user.cuids?.find((c: any) => c.cuid === cuid);
          const firstName = user.profile?.personalInfo?.firstName || '';
          const lastName = user.profile?.personalInfo?.lastName || '';
          const fullName = `${firstName} ${lastName}`.trim();

          const tableUserData: FilteredUserTableData = {
            uid: user.uid,
            email: user.email,
            isActive: user.isActive,
            fullName: fullName || undefined,
            displayName: fullName || user.email,
            isConnected: clientConnection?.isConnected || false,
          };

          const roles = clientConnection?.roles || [];

          if (roles.some((r: string) => ROLE_GROUPS.EMPLOYEE_ROLES.includes(r as any))) {
            tableUserData.employeeInfo = {
              jobTitle: user.profile?.employeeInfo?.jobTitle || undefined,
              department: user.profile?.employeeInfo?.department || undefined,
              startDate:
                user.profile?.employeeInfo?.startDate || user.profile?.createdAt || undefined,
            };
          }

          if (roles.includes(ROLES.VENDOR as string) && user._id) {
            const vendorEntity = await this.vendorService.getVendorByUserId(user._id.toString());
            if (vendorEntity) {
              const vendorRating = await this.maintenanceRequestDAO.getVendorAvgRating(
                user._id.toString()
              );
              tableUserData.vendorInfo = {
                companyName: vendorEntity.companyName || 'Unknown Company',
                businessType: vendorEntity.businessType || 'General Contractor',
                serviceType: vendorEntity.businessType || 'General Contractor',
                contactPerson: vendorEntity.contactPerson?.name || fullName,
                rating: vendorRating > 0 ? parseFloat(vendorRating.toFixed(1)) : 0,
                reviewCount: 0,
                completedJobs: 0,
                averageServiceCost: 0,
                averageResponseTime: 'N/A',
                isLinkedAccount: !!clientConnection.linkedVendorUid,
                isPrimaryVendor: !clientConnection.linkedVendorUid,
                linkedVendorUid: clientConnection.linkedVendorUid || null,
              };
            }
          }

          if (roles.includes(ROLES.TENANT as string)) {
            tableUserData.tenantInfo = {
              leaseStatus: user.profile?.tenantInfo?.leaseStatus || undefined,
              rentStatus: user.profile?.tenantInfo?.rentStatus || undefined,
            };
          }

          return tableUserData;
        })
      );

      await this.userCache.saveFilteredUsers(cuid, users, {
        filters: filterOptions,
        pagination: paginationOpts,
        totalCount: result.pagination?.total,
      });
      this.log.info(
        {
          cuid,
          count: users.length,
          total: result.pagination?.total,
        },
        'Filtered users cached'
      );

      return {
        success: true,
        data: {
          items: users,
          pagination: result.pagination!,
        },
        message: t('common.success.retrieved', { resource: 'Users' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          filterOptions,
          error: error.message || error,
        },
        'Error getting filtered users'
      );
      throw error;
    }
  }

  /**
   * Get user statistics for a client (for charts)
   * @param cuid - Client ID
   * @param currentUser - Current user context
   * @param filterOptions - Filter options
   * @returns User statistics for charts
   */
  async getUserStats(
    cuid: string,
    filterOptions: IUserFilterOptions
  ): Promise<ISuccessReturnData<IUserStats | any>> {
    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      if (filterOptions.role && typeof filterOptions.role === 'string') {
        filterOptions.role = [filterOptions.role as IUserRoleType];
      }

      // Note: Vendor stats have been moved to VendorService.getVendorStats()
      // This method now handles only user/employee statistics
      const stats = await this.clientDAO.getClientUsersStats(cuid, filterOptions);

      return {
        success: true,
        data: {
          departmentDistribution: stats.departmentDistribution,
          roleDistribution: stats.roleDistribution,
          totalFilteredUsers: stats.totalFilteredUsers,
        },
        message: t('common.success.retrieved', { resource: 'User statistics' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          filterOptions,
          error: error.message || error,
        },
        'Error getting user stats'
      );
      throw error;
    }
  }

  private async getUserProperties(userId: string, clientId: string): Promise<IUserProperty[]> {
    try {
      // Query properties managed by this user with minimal fields
      const result = await this.propertyDAO.getPropertiesByClientId(
        clientId,
        {
          managedBy: userId,
          deletedAt: null,
        },
        {
          limit: 50,
        }
      );

      const properties = result.items || [];

      return properties.map((property: any) => ({
        name: property.name || '',
        propertyId: property.id || '',
        pid: property.pid || '',
        location: this.formatPropertyLocation(property.address),
        units: property.maxAllowedUnits || 0,
        occupancy: this.formatOccupancy(property.occupancyStatus),
        since: this.formatDate(property.createdAt),
      }));
    } catch (error) {
      // Rethrown: an empty list would wrongly show the employee as managing no properties
      this.log.error({ error, userId, cuid: clientId }, 'Error getting user properties');
      throw error;
    }
  }

  /**
   * Build base profile structure
   */
  private buildBaseProfile(
    user: { profile: { contactInfo?: any } } & IUserPopulatedDocument,
    clientConnection: any,
    client: any
  ): any {
    const profile = user.profile || {};
    const personalInfo = profile.personalInfo || {};
    const contactInfo = profile.contactInfo || {};
    const roles = clientConnection.roles || [];
    const userType = this.determineUserType(roles, user.uid, client);

    return {
      profile: {
        firstName: personalInfo.firstName || '',
        lastName: personalInfo.lastName || '',
        fullName: `${personalInfo.firstName || ''} ${personalInfo.lastName || ''}`.trim(),
        avatar: personalInfo.avatar || '',
        phoneNumber: personalInfo.phoneNumber || contactInfo.phoneNumber || '',
        email: user.email,
        pendingEmail: user.pendingEmail || null,
        roles: roles,
        uid: user.uid,
        id: user.id,
        userType: userType,
        isActive: user.isActive,
      },
      status: user.isActive ? 'Active' : 'Inactive',
      userType,
      roles,
    };
  }

  private async buildUserDetailData(
    user: { profile: { contactInfo?: any } } & IUserPopulatedDocument,
    clientConnection: any,
    clientId: string,
    client: any
  ): Promise<IUserDetailResponse> {
    const response = this.buildBaseProfile(user, clientConnection, client);
    const profile = user.profile || {};

    switch (response.userType) {
      case 'primary_account_holder':
        // Primary account holders get all properties and enhanced employee info
        // response.properties = await this.getUserProperties(user._id.toString(), clientId);
        response.employeeInfo = await this.buildEmployeeInfo(
          user,
          profile,
          response.roles,
          response.properties,
          clientId
        );
        break;

      case 'employee':
        // Get properties for employees (excluding tenants)
        if (
          !response.roles.includes(IUserRole.TENANT as string) ||
          response.roles.includes(IUserRole.VENDOR as string)
        ) {
          response.properties = await this.getUserProperties(user._id.toString(), clientId);
        }
        response.employeeInfo = await this.buildEmployeeInfo(
          user,
          profile,
          response.roles,
          response.properties,
          clientId
        );
        break;

      case 'vendor':
        response.vendorInfo = await this.buildVendorInfo(
          user._id.toString(),
          profile,
          clientConnection,
          clientId
        );
        break;

      case 'tenant':
        response.tenantInfo = await this.buildTenantInfo(user, profile, clientId);
        break;
    }

    return response;
  }

  private async buildEmployeeInfo(
    user: IUserDocument,
    profile: { contactInfo?: any } & IProfileDocument,
    roles: any,
    userManagedProperties: IUserProperty[],
    cuid: string
  ): Promise<IEmployeeDetailInfo> {
    const employeeInfo = profile.employeeInfo || {};
    const contactInfo = profile.contactInfo || {};

    const hireDate = employeeInfo.startDate || user.createdAt;
    const tenure = this.calculateTenure(hireDate);

    // Responses name the supervisor by uid; only a supervisor of this client is exposed.
    let directManager = '';
    let supervisorUid = '';
    const supervisorUser = await this.findSupervisor(employeeInfo.reportsTo, cuid);
    if (supervisorUser) {
      supervisorUid = supervisorUser.uid;
      const supervisorProfile = await this.profileDAO.findFirst({ user: supervisorUser._id });
      if (supervisorProfile?.personalInfo) {
        const { firstName, lastName, displayName } = supervisorProfile.personalInfo;
        directManager = displayName || `${firstName || ''} ${lastName || ''}`.trim();
      }
    }

    // Fetch real task stats: maintenance requests managed by this employee + inspections
    const userId = user._id.toString();
    const [maintenanceStats, completedInspections, activeInspections, unitsManagedCount] =
      await Promise.all([
        this.maintenanceRequestDAO.getStats(cuid, { managedByUserId: userId }),
        this.inspectionDAO.countDocuments({
          cuid,
          inspectorUid: user.uid,
          status: InspectionStatus.APPROVED,
          deletedAt: null,
        }),
        this.inspectionDAO.countDocuments({
          cuid,
          inspectorUid: user.uid,
          status: {
            $in: [
              InspectionStatus.SCHEDULED,
              InspectionStatus.IN_PROGRESS,
              InspectionStatus.SUBMITTED,
              InspectionStatus.PENDING_REVIEW,
            ],
          },
          deletedAt: null,
        }),
        this.propertyUnitDAO.countDocuments({
          cuid,
          managedBy: new Types.ObjectId(userId),
          deletedAt: null,
        }),
      ]);

    return {
      employeeId: employeeInfo.employeeId || '',
      hireDate: hireDate,
      tenure: tenure,
      employmentType: 'Full-Time',
      department: employeeInfo.department || 'operations',
      position: this.determinePrimaryRole(roles),
      directManager,
      supervisorUid,

      // Skills and expertise — keyed by department
      skills: (() => {
        const dept = (employeeInfo.department || 'other') as string;
        const DEPT_SKILLS: Record<string, string[]> = {
          maintenance: [
            'HVAC Systems',
            'Plumbing & Electrical',
            'Preventive Maintenance',
            'Work Order Management',
            'Safety Compliance',
            'Vendor Coordination',
          ],
          operations: [
            'Property Management',
            'Tenant Relations',
            'Lease Administration',
            'Facility Oversight',
            'Move-In / Move-Out Coordination',
            'Vendor Management',
          ],
          accounting: [
            'Rent Collection',
            'Financial Reporting',
            'Accounts Payable / Receivable',
            'Budgeting & Forecasting',
            'Reconciliation',
            'Compliance & Auditing',
          ],
          management: [
            'Strategic Planning',
            'Team Leadership',
            'Portfolio Management',
            'Stakeholder Communication',
            'Policy Development',
            'Performance Oversight',
          ],
          security: [
            'Access Control',
            'Incident Reporting',
            'Surveillance Monitoring',
            'Emergency Response',
            'Patrol Coordination',
            'Safety Inspections',
          ],
          other: [
            'Administrative Support',
            'Communication',
            'Record Keeping',
            'Customer Service',
            'Problem Solving',
          ],
        };
        return DEPT_SKILLS[dept] ?? DEPT_SKILLS['other'];
      })(),

      // Office information
      officeInfo: {
        address: contactInfo.officeAddress || 'N/A',
        city: contactInfo.officeCity || 'N/A',
        workHours: contactInfo.workHours || 'N/A',
      },

      // Emergency contact
      emergencyContact: employeeInfo.emergencyContact || {
        name: 'N/A',
        relationship: 'N/A',
        phone: 'N/A',
      },

      stats: {
        propertiesManaged: userManagedProperties.length,
        unitsManaged: unitsManagedCount,
        tasksCompleted: maintenanceStats.completed + completedInspections,
        activeTasks: maintenanceStats.assigned + maintenanceStats.inProgress + activeInspections,
      },

      // Employment tags/badges
      tags: this.generateEmployeeTags(employeeInfo, roles),
    };
  }

  private async buildVendorInfo(
    userid: string,
    profile: any,
    clientConnection: any,
    cuid: string
  ): Promise<IVendorDetailInfo> {
    const _personalInfo = profile.personalInfo || {};

    const vendor = await this.vendorService.getVendorByUserId(userid);
    const vendorInfo = vendor;

    // get linked users if this is a primary vendor
    let linkedUsers: any[] = [];
    if (!clientConnection.linkedVendorUid && vendor?.vuid) {
      try {
        const linkedUsersResult = await this.userDAO.getLinkedVendorUsers(vendor.vuid, cuid);
        linkedUsers = linkedUsersResult.items.map((linkedUser: any) => {
          const personalInfo = linkedUser.profile?.personalInfo || {};
          return {
            uid: linkedUser.uid,
            displayName:
              personalInfo.displayName ||
              `${personalInfo.firstName || ''} ${personalInfo.lastName || ''}`.trim() ||
              linkedUser.email,
            email: linkedUser.email,
            isActive: linkedUser.isActive,
            phoneNumber: personalInfo.phoneNumber || undefined,
          };
        });
      } catch (error) {
        this.log.error({ error }, 'Error fetching linked vendor users');
        linkedUsers = [];
      }
    }

    const clientConn = vendorInfo?.connectedClients?.find((c: any) => c.cuid === cuid);
    const payoutAccount = clientConn?.payoutAccount;

    // Fetch real maintenance stats and rating for this vendor
    const [maintenanceStats, avgRating] = await Promise.all([
      this.maintenanceRequestDAO.getStats(cuid, { vendorUserId: userid }),
      this.maintenanceRequestDAO.getVendorAvgRating(userid),
    ]);

    return {
      vuid: vendorInfo?.vuid || '',
      companyName: vendorInfo?.companyName || _personalInfo.displayName || '',
      businessType: vendorInfo?.businessType || 'General Contractor',
      yearsInBusiness: vendorInfo?.yearsInBusiness || 0,
      registrationNumber: vendorInfo?.registrationNumber || '',
      taxId: vendorInfo?.taxId || '',

      address: {
        fullAddress: vendorInfo?.address?.fullAddress || '',
        street: vendorInfo?.address?.street || '',
        city: vendorInfo?.address?.city || '',
        state: vendorInfo?.address?.state || '',
        country: vendorInfo?.address?.country || '',
        postCode: vendorInfo?.address?.postCode || '',
      },

      // Services
      servicesOffered: vendorInfo?.servicesOffered || {},

      serviceAreas: {
        maxDistance: vendorInfo?.serviceAreas?.maxDistance || 25,
      },

      // Insurance - all fields must have values (not undefined)
      insuranceInfo: {
        provider: vendorInfo?.insuranceInfo?.provider || '',
        policyNumber: vendorInfo?.insuranceInfo?.policyNumber || '',
        expirationDate: vendorInfo?.insuranceInfo?.expirationDate || null,
        coverageAmount: vendorInfo?.insuranceInfo?.coverageAmount || 0,
      },

      // Contact person - all fields must have values (not undefined)
      contactPerson: {
        name: vendorInfo?.contactPerson?.name || _personalInfo.displayName || '',
        jobTitle: vendorInfo?.contactPerson?.jobTitle || 'Employee',
        email: vendorInfo?.contactPerson?.email || '',
        phone: vendorInfo?.contactPerson?.phone || _personalInfo.phoneNumber || '',
      },

      stats: {
        completedJobs: maintenanceStats.completed,
        activeJobs: maintenanceStats.assigned + maintenanceStats.inProgress,
        rating: String(avgRating > 0 ? avgRating.toFixed(1) : '0'),
        responseTime:
          maintenanceStats.avgResolutionDays > 0 ? `${maintenanceStats.avgResolutionDays}d` : 'N/A',
        onTimeRate: maintenanceStats.completed > 0 ? `${maintenanceStats.onTimeRate}%` : 'N/A',
      },

      // Vendor tags
      tags: this.generateVendorTags(vendorInfo, clientConnection),

      // Linked vendor info if applicable
      isLinkedAccount: !!clientConnection.linkedVendorUid,
      linkedVendorUid: clientConnection.linkedVendorUid || null,
      isPrimaryVendor: !clientConnection.linkedVendorUid,

      // Per-client payout account status (read from connectedClients, not PaymentProcessor)
      payoutAccount: payoutAccount
        ? {
            isSetup: payoutAccount.isSetup ?? false,
            payoutsEnabled: payoutAccount.payoutsEnabled ?? false,
            chargesEnabled: payoutAccount.chargesEnabled ?? false,
          }
        : undefined,

      // Linked users (only for primary vendors)
      ...(linkedUsers.length > 0 ? { linkedUsers } : {}),
    };
  }

  private async buildTenantInfo(
    user: any,
    profile: any,
    clientId: string
  ): Promise<ITenantDetailInfo> {
    const tenantInfo = profile.tenantInfo || {};

    // Filter client-specific arrays by current client's cuid
    // This ensures we only return data relevant to the requesting client
    const filteredEmployerInfo = (tenantInfo.employerInfo || []).filter(
      (employer: any) => employer.cuid === clientId
    );

    const filteredActiveLeases = (tenantInfo.activeLeases || []).filter(
      (lease: any) => lease.cuid === clientId
    );

    const filteredBackgroundChecks = (tenantInfo.backgroundChecks || []).filter(
      (check: any) => check.cuid === clientId
    );

    // ITenantDetailInfo extends TenantInfo, so return TenantInfo fields directly
    return {
      // Client-specific data (filtered)
      employerInfo: filteredEmployerInfo,
      activeLeases: filteredActiveLeases,
      backgroundChecks: filteredBackgroundChecks,

      // Shared data (not filtered)
      rentalReferences: tenantInfo.rentalReferences || [],
      pets: tenantInfo.pets || [],
      emergencyContact: tenantInfo.emergencyContact || undefined,
    };
  }

  private generateVendorTags(
    vendorInfo: IVendor | null,
    clientConnection: IClientUserConnections
  ): string[] {
    if (!vendorInfo) return [];
    const tags = [];

    if (vendorInfo.businessType) {
      tags.push(vendorInfo.businessType);
    }

    if (vendorInfo.insuranceInfo?.expirationDate) {
      const expirationDate = new Date(vendorInfo.insuranceInfo.expirationDate);
      if (expirationDate > new Date()) {
        tags.push('Insured');
      }
    }

    if ((vendorInfo.yearsInBusiness ?? 0) > 5) {
      tags.push('Established');
    }

    if (clientConnection.linkedVendorUid) {
      tags.push('Sub-contractor');
    } else {
      tags.push('Primary Vendor');
    }

    const services = vendorInfo.servicesOffered || {};
    const activeServices = Object.keys(services).filter(
      (key) => (services as Record<string, unknown>)[key]
    );
    if (activeServices.length > 0) {
      tags.push(`${activeServices.length} Services`);
    }

    return tags;
  }

  private calculateTenure(hireDate: Date): string {
    const now = new Date();
    const hire = new Date(hireDate);
    const diffDays = calcDaysElapsed(hire, now);
    const years = Math.floor(diffDays / 365);
    const months = Math.floor((diffDays % 365) / 30);

    if (years > 0) {
      return years === 1 ? '1 Year' : `${years} Years`;
    } else if (months > 0) {
      return months === 1 ? '1 Month' : `${months} Months`;
    } else {
      return 'Less than 1 Month';
    }
  }

  private determinePrimaryRole(roles: string[]): string {
    const roleHierarchy = {
      super_admin: 'Super Administrator',
      admin: 'Administrator',
      manager: 'Property Manager',
      staff: 'Staff Member',
      vendor: 'Vendor',
      tenant: 'Tenant',
    };

    for (const [roleKey, roleLabel] of Object.entries(roleHierarchy)) {
      if (roles.includes(roleKey)) {
        return roleLabel;
      }
    }

    return 'Staff Member';
  }

  private determineUserType(
    roles: string[],
    userId: string,
    client: any
  ): 'employee' | 'vendor' | 'tenant' | 'primary_account_holder' {
    // Check if user is the primary account holder (accountAdmin) first
    if (client.accountAdmin?.toString() === userId) {
      return 'primary_account_holder';
    }

    // Employee roles include both enum values and additional string values
    const employeeRoles = [IUserRole.STAFF, IUserRole.ADMIN, IUserRole.MANAGER, 'super_admin'];

    if (roles.some((r: string) => employeeRoles.includes(r as any))) {
      return 'employee';
    } else if (roles.includes(IUserRole.VENDOR as string)) {
      return 'vendor';
    } else if (roles.includes(IUserRole.TENANT as string)) {
      return 'tenant';
    }
    return 'employee';
  }

  private formatPropertyLocation(address: any): string {
    if (!address) return 'Location not specified';
    if (address.fullAddress) return address.fullAddress;

    const parts = [];
    if (address.street) parts.push(address.street);
    if (address.city) parts.push(address.city);
    if (address.state) parts.push(address.state);

    return parts.length > 0 ? parts.join(', ') : 'Location not specified';
  }

  // Returns a rough occupancy percentage based on status label alone.
  // 'partially_occupied' is approximated as 50% — actual occupancy
  // requires unit-level data which is not available at this call site.
  private formatOccupancy(occupancyStatus?: string): string {
    switch (occupancyStatus) {
      case 'partially_occupied':
        return '50%';
      case 'occupied':
        return '100%';
      default:
        return '0%';
    }
  }

  private formatDate(date: Date): string {
    if (!date) return '';
    return new Date(date).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
    });
  }

  private generateEmployeeTags(employeeInfo: any, roles: string[]): string[] {
    const tags = [];

    // Employment type
    if (employeeInfo.employmentType) {
      tags.push(employeeInfo.employmentType);
    } else {
      tags.push('Full-Time');
    }

    // Performance indicators (placeholder)
    if (roles.includes(ROLES.MANAGER as string) || roles.includes(ROLES.ADMIN as string)) {
      tags.push('Top Performer');
    }

    // Certifications (placeholder)
    if (employeeInfo.certifications && employeeInfo.certifications.length > 0) {
      tags.push('Certified');
    }

    // Access levels (placeholder)
    if (roles.includes(ROLES.MANAGER as string)) {
      tags.push('Master Key Access');
    }

    return tags;
  }

  /**
   * Handle existing user by adding them to the client (moved from InvitationService)
   */
  async addExistingUserToClient(
    existingUser: any,
    role: IUserRoleType,
    client: { id: string; cuid: string; displayName: string },
    linkedVendorUid?: string,
    session?: any
  ): Promise<any> {
    return await this.userDAO.addUserToClient(
      existingUser._id.toString(),
      role as IUserRoleType,
      {
        id: client.id.toString(),
        cuid: client.cuid,
        clientDisplayName: client.displayName,
      },
      linkedVendorUid,
      session
    );
  }

  /**
   * Create new user from invitation data (moved from InvitationService)
   */
  async createUserFromInvitationData(
    invitationData: any,
    userData: any,
    client: { id: string; cuid: string; displayName: string },
    linkedVendorUid?: string,
    session?: any
  ): Promise<any> {
    const user = await this.userDAO.createUserFromInvitation(
      { cuid: client.cuid, displayName: client.displayName },
      invitationData,
      userData,
      linkedVendorUid,
      session
    );

    if (!user) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'create user account' }),
      });
    }

    const profileData = this.buildProfileFromInvitationData(user, invitationData, userData);
    await this.profileDAO.createUserProfile(user._id, profileData, session);

    return user;
  }

  /**
   * Build profile data from invitation and user data (moved from InvitationService)
   */
  buildProfileFromInvitationData(user: any, invitation: any, userData: any): any {
    return {
      user: user._id,
      puid: user.uid,
      personalInfo: {
        firstName: invitation.personalInfo.firstName,
        lastName: invitation.personalInfo.lastName,
        displayName: invitation.inviteeFullName,
        phoneNumber: invitation.personalInfo.phoneNumber || '',
        location: userData.location || 'Unknown',
      },
      settings: {
        lang: userData.lang || 'en',
        timeZone: userData.timeZone || 'UTC',
        theme: 'light',
        loginType: 'password',
        notifications: { ...DEFAULT_NOTIFICATION_SETTINGS },
        gdprSettings: {
          dataRetentionPolicy: 'standard',
          dataProcessingConsent: false,
          retentionExpiryDate: new Date(Date.now() + daysInMs(365 * 7)),
        },
      },
      policies: {
        tos: {
          accepted: userData.termsAccepted || false,
          acceptedOn: userData.termsAccepted ? new Date() : null,
        },
        // The account-setup checkbox covers both the Terms of Service and the Privacy Policy
        privacy: {
          accepted: userData.termsAccepted || false,
          acceptedOn: userData.termsAccepted ? new Date() : null,
        },
        marketing: {
          accepted: userData.newsletterOptIn || false,
          acceptedOn: userData.newsletterOptIn ? new Date() : null,
        },
      },
    };
  }

  /**
   * Handle user creation or linking based on existence (moved from InvitationService)
   */
  async processUserForClientInvitation(
    invitation: any,
    invitationData: any,
    client: { id: string; cuid: string; displayName: string },
    linkedVendorUid?: string,
    session?: any
  ): Promise<any> {
    const existingUser = await this.userDAO.getActiveUserByEmail(invitation.inviteeEmail);

    if (existingUser) {
      return await this.addExistingUserToClient(
        existingUser,
        invitation.role as IUserRoleType,
        client,
        linkedVendorUid,
        session
      );
    } else {
      return await this.createUserFromInvitationData(
        invitation,
        invitationData,
        client,
        linkedVendorUid,
        session
      );
    }
  }

  /**
   * Get user with client context validation - Base method for user operations
   */
  async getUserWithClientContext(
    userId: string,
    cuid: string,
    opts?: IFindOptions
  ): Promise<any | null> {
    try {
      if (!userId || !cuid) return null;

      const user = await this.userDAO.findFirst(
        {
          _id: new Types.ObjectId(userId),
          'cuids.cuid': cuid,
        },
        opts
      );

      return user;
    } catch (error) {
      this.log.error({ error, userId, cuid }, 'Failed to get user with client context');
      return null;
    }
  }

  async getUserSupervisor(userId: string, cuid: string): Promise<string | null> {
    try {
      if (!userId) return null;

      const user = await this.getUserWithClientContext(userId, cuid, {
        populate: 'profile',
      });

      if (!user || !user.profile?.employeeInfo?.reportsTo) {
        return null;
      }

      const reportsTo = user.profile.employeeInfo.reportsTo;
      const supervisor = await this.findSupervisor(reportsTo, cuid);

      if (!supervisor) {
        this.log.warn(
          {
            userId,
            reportsTo: String(reportsTo),
            cuid,
          },
          'Supervisor not found or not in same client'
        );
        return null;
      }

      return supervisor._id.toString();
    } catch (error) {
      this.log.error({ error, userId, cuid }, 'Failed to find user supervisor');
      return null;
    }
  }

  /**
   * Resolves the supervisor uid a request names to that user's ObjectId (what
   * employeeInfo.reportsTo stores). Throws unless the uid is an active employee of this
   * client — a uid from another client is rejected — and is not the employee themselves.
   */
  async resolveSupervisorId(
    cuid: string,
    supervisorUid: string,
    employeeUserId?: string
  ): Promise<Types.ObjectId> {
    const supervisorId = await resolveConnectedUserId(
      this.userDAO,
      cuid,
      supervisorUid,
      SUPERVISOR_NOT_EMPLOYEE_MESSAGE,
      ROLE_GROUPS.EMPLOYEE_ROLES
    );
    if (employeeUserId && supervisorId.toString() === employeeUserId) {
      throw new BadRequestError({ message: t('user.errors.cannotReportToSelf') });
    }
    return supervisorId;
  }

  /**
   * Finds the user a stored reportsTo points at, when they belong to this client. Profiles
   * store the supervisor's ObjectId; a uid (invitation metadata, legacy values) also resolves.
   */
  async findSupervisor(reportsTo: unknown, cuid: string): Promise<IUserDocument | null> {
    if (!reportsTo || !cuid) return null;

    const ref = String(reportsTo);
    const supervisorFilter = SHORT_UID_REGEX.test(ref)
      ? { uid: ref }
      : OBJECT_ID_HEX_REGEX.test(ref)
        ? { _id: new Types.ObjectId(ref) }
        : null;
    if (!supervisorFilter) return null;

    return this.userDAO.findFirst({ ...supervisorFilter, deletedAt: null, 'cuids.cuid': cuid });
  }

  async getUserDisplayName(userId: string, cuid: string): Promise<string> {
    try {
      if (!userId || userId === 'system') return 'System';

      const user = await this.getUserWithClientContext(userId, cuid, {
        populate: 'profile',
      });

      if (!user || !user.profile) return 'Unknown User';

      const { firstName, lastName, displayName } = user.profile.personalInfo;
      return displayName || `${firstName} ${lastName}`.trim() || user.email || 'Unknown User';
    } catch (error) {
      this.log.error({ error, userId, cuid }, 'Failed to get user display name');
      return 'Unknown User';
    }
  }

  async getUserAnnouncementFilters(userId: string, cuid: string): Promise<IAnnouncementTargeting> {
    try {
      const user = await this.getUserWithClientContext(userId, cuid, {
        populate: 'profile',
      });

      if (!user) {
        this.log.warn({ userId, cuid }, 'User not found for announcement filters');
        return { roles: [] };
      }

      const clientConnection = user.cuids?.find((c: any) => c.cuid === cuid);
      const roles = clientConnection?.roles || [];

      // Get department from employee profile
      const department = user.profile?.employeeInfo?.department;

      // Get vendor ID for users associated with vendors
      let vendorId: string | undefined;

      // Check if user is directly linked to a vendor (sub-contractor/employee)
      if (clientConnection?.linkedVendorUid) {
        vendorId = clientConnection.linkedVendorUid;
      }
      // Check if user has vendor role and is a primary vendor
      else if (roles.includes(ROLES.VENDOR as string)) {
        try {
          const vendorEntity = await this.vendorService.getVendorByUserId(user._id.toString());
          if (vendorEntity && vendorEntity.vuid) {
            vendorId = vendorEntity.vuid;
          }
        } catch (error) {
          this.log.warn(
            {
              userId,
              error: error instanceof Error ? error.message : 'Unknown error',
            },
            'Failed to get vendor entity for primary vendor'
          );
        }
      }
      // Check if staff user is associated with a vendor through profile
      else if (roles.includes(ROLES.STAFF as string) && user.profile?.vendorInfo?.linkedVendorUid) {
        vendorId = user.profile.vendorInfo.linkedVendorUid;
      }

      const notificationPrefs = user.profile?.settings?.notifications;
      return {
        roles,
        vendorId,
        department,
        seesAllDepartments: roles.some((role: string) =>
          (ROLE_GROUPS.MANAGEMENT_ROLES as readonly string[]).includes(role)
        ),
        disabledCategories: getDisabledCategories(notificationPrefs, { roles, department }),
        inAppDisabled: notificationPrefs?.inAppNotifications === false,
      };
    } catch (error) {
      this.log.error({ userId, cuid, error }, 'Error getting user announcement filters');
      return { roles: [] };
    }
  }

  /**
   * Starts a login-email change. The address only becomes the login email once the link sent to
   * it is confirmed (AuthService.confirmEmailChange). Self-service, or staff acting on a tenant.
   * Requesting the address already pending re-sends the confirmation link.
   */
  async requestEmailChange(
    cuid: string,
    actor: ICurrentUser,
    targetUser: string | IUserDocument,
    newEmail: string
  ): Promise<ISuccessReturnData<IEmailChangeStatus>> {
    const pendingEmail = newEmail.trim().toLowerCase();
    const target = await this.getEmailChangeTarget(cuid, actor, targetUser);

    if (pendingEmail === target.email.trim().toLowerCase()) {
      throw new BadRequestError({ message: t('user.emailChange.sameAsCurrent') });
    }
    await Promise.all([
      this.assertEmailAvailable(pendingEmail, target),
      this.assertEmailNotBillingLocked(target),
    ]);

    const isResend = pendingEmail === target.pendingEmail;
    const status = await this.issueEmailChangeToken(target, pendingEmail, actor, cuid);
    if (!isResend) {
      this.queueEmailChangeNotice(target, pendingEmail, actor);
    }

    return {
      success: true,
      data: status,
      message: t(isResend ? 'user.emailChange.resent' : 'user.emailChange.requested', {
        email: pendingEmail,
      }),
    };
  }

  async cancelEmailChange(
    cuid: string,
    actor: ICurrentUser,
    targetUid: string
  ): Promise<ISuccessReturnData<IEmailChangeStatus>> {
    const target = await this.getEmailChangeTarget(cuid, actor, targetUid);
    if (!target.pendingEmail) {
      throw new BadRequestError({ message: t('user.emailChange.noPendingChange') });
    }

    await this.userDAO.clearPendingEmail(target._id.toString());
    await this.invalidateUserDetailEverywhere(target);
    this.log.info({ uid: target.uid, cancelledBy: actor.uid }, 'Email change cancelled');

    return {
      success: true,
      data: { uid: target.uid, email: target.email, pendingEmail: null, expiresAt: null },
      message: t('user.emailChange.cancelled'),
    };
  }

  /**
   * Self-service is always allowed. Otherwise the actor needs USER update rights in `cuid` and the
   * target must be a connected tenant there holding no staff/vendor role anywhere — a privileged
   * login must never be re-pointed by someone else.
   */
  private async getEmailChangeTarget(
    cuid: string,
    actor: ICurrentUser,
    targetUser: string | IUserDocument
  ): Promise<IUserDocument> {
    const target =
      typeof targetUser === 'string'
        ? await this.userDAO.findFirst(
            { uid: targetUser, deletedAt: null },
            { populate: 'profile' }
          )
        : targetUser;
    if (!target || target.deletedAt) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }
    if (target.uid === actor.uid) {
      return target;
    }

    const connection = target.cuids?.find((c) => c.cuid === cuid);
    if (actor.client?.cuid !== cuid || !connection?.isConnected) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const holdsOnlyTenantRoles = (target.cuids ?? []).every((c) =>
      (c.roles ?? []).every((role) => role === ROLES.TENANT)
    );
    if (!connection.roles.includes(ROLES.TENANT) || !holdsOnlyTenantRoles) {
      throw new ForbiddenError({ message: t('user.emailChange.tenantOnly') });
    }

    const canUpdate = await this.permissionService.canAccessResource(
      actor,
      PermissionResource.USER,
      PermissionAction.UPDATE,
      target
    );
    if (!canUpdate) {
      throw new ForbiddenError({
        message: t('common.errors.insufficientPermissions', { action: 'update', resource: 'user' }),
      });
    }
    return target;
  }

  private async assertEmailAvailable(email: string, target: IUserDocument): Promise<void> {
    if (await this.userDAO.isEmailTaken(email, target._id.toString())) {
      throw new ConflictError({ message: t('user.emailChange.emailTaken') });
    }
  }

  /** The account owner's email is the billing contact, so it is frozen once billing exists. */
  private async assertEmailNotBillingLocked(target: IUserDocument): Promise<void> {
    const ownedClients = await this.clientDAO.aggregate([
      { $match: { accountAdmin: target._id } },
      { $project: { cuid: 1 } },
    ]);
    if (!ownedClients.length) return;

    const billedSubscription = await this.subscriptionDAO.findFirst({
      cuid: { $in: ownedClients.map((client) => client.cuid) },
      'billing.customerId': { $exists: true, $ne: '' },
    });
    if (billedSubscription) {
      throw new BadRequestError({ message: t('client.errors.immutableFieldLocked') });
    }
  }

  private async issueEmailChangeToken(
    target: IUserDocument,
    pendingEmail: string,
    actor: ICurrentUser,
    cuid: string
  ): Promise<IEmailChangeStatus> {
    const plainToken = hashGenerator({ byteLength: 32 });
    const expiresAt = new Date(Date.now() + EMAIL_CHANGE_TTL_HOURS * 60 * 60 * 1000);

    await this.userDAO.setPendingEmail(target._id.toString(), {
      pendingEmail,
      tokenHash: hashToken(plainToken),
      expiresAt,
      requestedBy: actor.uid,
    });
    await this.invalidateUserDetailEverywhere(target);

    const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
    emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_ACTIVATION_JOB, {
      to: pendingEmail,
      subject: t('user.emailChange.verifySubject'),
      emailType: MailType.EMAIL_CHANGE_VERIFICATION,
      data: {
        fullname: target.profile?.fullname || target.email,
        newEmail: pendingEmail,
        requestedByName: this.getEmailChangeRequesterName(target, actor),
        confirmUrl: `${envVariables.FRONTEND.URL}/email_change/confirm?t=${plainToken}`,
        expiresInHours: EMAIL_CHANGE_TTL_HOURS,
      },
    });
    this.log.info({ uid: target.uid, requestedBy: actor.uid, cuid }, 'Email change requested');

    return { uid: target.uid, email: target.email, pendingEmail, expiresAt };
  }

  private queueEmailChangeNotice(
    target: IUserDocument,
    pendingEmail: string,
    actor: ICurrentUser
  ): void {
    const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
    emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_ACTIVATION_JOB, {
      to: target.email,
      subject: t('user.emailChange.noticeSubject'),
      emailType: MailType.EMAIL_CHANGE_NOTICE,
      data: {
        fullname: target.profile?.fullname || target.email,
        newEmail: pendingEmail,
        requestedByName: this.getEmailChangeRequesterName(target, actor),
        stage: 'requested',
      },
    });
  }

  private getEmailChangeRequesterName(target: IUserDocument, actor: ICurrentUser): string {
    if (target.uid === actor.uid) return '';
    return actor.fullname || actor.displayName || '';
  }

  private async invalidateUserDetailEverywhere(user: IUserDocument): Promise<void> {
    await Promise.all(
      (user.cuids ?? []).map((connection) =>
        this.userCache.invalidateUserDetail(connection.cuid, user.uid).catch((error: unknown) => {
          this.log.warn({ uid: user.uid, error }, 'Failed to invalidate user detail cache');
        })
      )
    );
  }

  /**
   * Get tenants by client with filtering and pagination
   * @param cuid - Client unique identifier
   * @param filters - Optional tenant-specific filters
   * @param pagination - Optional pagination parameters
   * @param currentUser - Current user context for permissions
   * @returns Promise resolving to paginated tenant users with tenant-specific data
   */
  /**
   * Get available tenants for lease assignment
   * Returns tenants who don't have any active leases for this client
   */
  async getAvailableTenantsForLease(cuid: string): Promise<
    ISuccessReturnData<
      Array<{
        uid: string;
        email: string;
        fullName: string;
        phoneNumber?: string;
        avatar?: { url: string; filename: string };
      }>
    >
  > {
    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      // Validate client exists
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      // Get all tenants for this client
      const result = await this.userDAO.getTenantsByClient(
        cuid,
        undefined,
        { limit: 1000, skip: 0 } // Get all tenants
      );

      // Filter tenants without active leases
      const availableTenants = result.items
        .filter((tenant: any) => {
          const tenantInfo = tenant.profile?.tenantInfo;
          if (!tenantInfo) return true; // No tenant info means no leases

          // Get active leases for this specific client
          const activeLeases =
            tenantInfo.activeLeases?.filter(
              (lease: any) => lease.cuid === cuid && lease.confirmed
            ) || [];

          return activeLeases.length === 0;
        })
        .map((tenant: any) => {
          const personalInfo = tenant.profile?.personalInfo || {};

          // The lease form sends this uid back as tenantInfo.uid
          return {
            uid: tenant.uid,
            email: tenant.email,
            fullName:
              `${personalInfo.firstName || ''} ${personalInfo.lastName || ''}`.trim() ||
              tenant.email,
            phoneNumber: personalInfo.phoneNumber,
            avatar: personalInfo.avatar,
          };
        });

      this.log.info(
        {
          cuid,
          total: result.items.length,
          available: availableTenants.length,
        },
        'Available tenants retrieved'
      );
      await this.signAvatars(availableTenants.map((tenant: any) => tenant.avatar));

      return {
        success: true,
        data: availableTenants,
        message: t('common.success.retrieved', { resource: 'Tenants' }),
      };
    } catch (error: any) {
      this.log.error(
        {
          cuid,
          error: error.message || error,
        },
        'Error getting available tenants'
      );
      throw error;
    }
  }

  async getTenantsByClient(
    cuid: string,
    filters?: ITenantFilterOptions,
    pagination?: IFindOptions,
    currentUser?: ICurrentUser
  ): Promise<ISuccessReturnData<IPaginatedResult<any[]>>> {
    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      if (currentUser && currentUser.client.cuid !== cuid) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'view',
            resource: 'tenants',
          }),
        });
      }

      const result = await this.userDAO.getTenantsByClient(cuid, filters, pagination);
      const enrichedTenants = await Promise.all(
        result.items.map(async (tenant: any) => {
          const personalInfo = tenant.profile?.personalInfo || {};
          const tenantInfo = tenant.profile?.tenantInfo || {};

          // Extract isConnected for this specific client
          const clientConnection = tenant.cuids?.find((c: any) => c.cuid === cuid);
          const isConnected = clientConnection?.isConnected ?? false;

          // Fetch minimal active lease info for table display
          const activeLeases = await this.leaseDAO.list({
            cuid,
            tenantId: tenant._id, // Use tenant._id from aggregation result
            status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE] },
            deletedAt: null,
          });

          // Get the most recent active lease (if multiple exist)
          const activeLease = activeLeases.items?.[0];

          // Lightweight lease info for table display
          let leaseInfo: any = {};

          if (activeLease) {
            // Extract address - handle both string and AddressDetails object
            const address = activeLease.property?.address;
            const propertyAddress = typeof address === 'string' ? address : address?.fullAddress;

            // Calculate rent status from most recent payment
            let rentStatus = 'n/a';
            const recentPayments = await this.paymentDAO.list({
              cuid,
              tenant: tenant._id,
              lease: activeLease._id,
              paymentType: PaymentRecordType.RENT,
              limit: 1,
              sortBy: 'dueDate',
              sort: 'desc',
            });

            if (recentPayments.items && recentPayments.items.length > 0) {
              const latestPayment = recentPayments.items[0];
              const now = new Date();
              const dueDate = new Date(latestPayment.dueDate);

              if (latestPayment.status === 'paid') {
                rentStatus = 'current'; // Frontend expects 'current' not 'paid'
              } else if (
                latestPayment.status === 'overdue' ||
                (latestPayment.status === 'pending' && dueDate < now)
              ) {
                rentStatus = 'overdue';
              } else if (latestPayment.status === 'pending') {
                rentStatus = 'pending';
              }
            }

            leaseInfo = {
              leaseStatus: activeLease.status,
              propertyName: propertyAddress, // Frontend expects propertyName
              propertyAddress, // Keep for backwards compatibility
              rentAmount: activeLease.fees?.rentAmount, // Keep in cents - frontend formatCurrency will convert
              rentStatus,
            };
          } else {
            leaseInfo = {
              leaseStatus: 'no_active_lease',
            };
          }

          return {
            id: tenant._id,
            uid: tenant.uid,
            email: tenant.email,
            isActive: tenant.isActive,
            isConnected,
            fullName: `${personalInfo.firstName || ''} ${personalInfo.lastName || ''}`.trim(),
            displayName:
              personalInfo.displayName ||
              `${personalInfo.firstName || ''} ${personalInfo.lastName || ''}`.trim() ||
              tenant.email,
            phoneNumber: personalInfo.phoneNumber,
            avatar: personalInfo.avatar,
            tenantInfo: {
              ...leaseInfo,
              employerInfo: tenantInfo.employerInfo,
              rentalReferences: tenantInfo.rentalReferences,
              pets: tenantInfo.pets,
              emergencyContact: tenantInfo.emergencyContact,
              backgroundCheckStatus: tenantInfo.backgroundCheckStatus,
            },
            createdAt: tenant.createdAt,
            updatedAt: tenant.updatedAt,
          };
        })
      );

      const enrichedResult = {
        items: enrichedTenants,
        pagination: result.pagination,
      };

      this.log.info({ cuid, count: enrichedTenants.length }, 'Tenants retrieved');
      await this.signAvatars(enrichedTenants.map((tenant: any) => tenant.avatar));

      return {
        success: true,
        data: enrichedResult,
        message: t('common.success.retrieved', { resource: 'Tenants' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          filters,
          error: error.message || error,
        },
        'Error getting tenants by client'
      );
      throw error;
    }
  }

  /**
   * Get tenant statistics for a client
   * @param cuid - Client unique identifier
   * @param filters - Optional tenant filters
   * @param currentUser - Current user context for permissions
   * @returns Promise resolving to tenant statistics
   */
  async getTenantStats(
    cuid: string,
    filters?: import('@interfaces/user.interface').ITenantFilterOptions,
    currentUser?: ICurrentUser
  ): Promise<ISuccessReturnData<import('@interfaces/user.interface').ITenantStats>> {
    try {
      if (!cuid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      // Validate client exists
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      // Optional permission check if currentUser is provided
      if (currentUser && currentUser.client.cuid !== cuid) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'view',
            resource: 'tenant_stats',
          }),
        });
      }

      // Get stats from DAO
      const stats = await this.userDAO.getTenantStats(cuid, filters);

      // Enhance stats with property names if we have property IDs
      if (stats.distributionByProperty?.length > 0) {
        const enhancedDistribution = await Promise.all(
          stats.distributionByProperty.map(async (item) => {
            try {
              const property = await this.propertyDAO.findById(item.propertyId);
              return {
                ...item,
                propertyName: property?.name || item.propertyName || `Property ${item.propertyId}`,
              };
            } catch (error) {
              this.log.warn({ error }, `Failed to get property name for ${item.propertyId}`);
              return item;
            }
          })
        );
        stats.distributionByProperty = enhancedDistribution;
      }

      this.log.info({ cuid, total: stats.total }, 'Tenant stats retrieved');

      return {
        success: true,
        data: stats,
        message: t('common.success.retrieved', { resource: 'Tenant statistics' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          filters,
          error: error.message || error,
        },
        'Error getting tenant stats'
      );
      throw error;
    }
  }

  async getClientTenantDetails(
    cuid: string,
    tenantUid: string,
    currentUser?: ICurrentUser,
    include?: string[]
  ): Promise<ISuccessReturnData<import('@interfaces/user.interface').IClientTenantDetails>> {
    try {
      if (!cuid || !tenantUid) {
        throw new BadRequestError({
          message: t('client.errors.missingParameters'),
        });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      if (currentUser && currentUser.client.cuid !== cuid) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'view',
            resource: 'tenant_details',
          }),
        });
      }

      const rawTenantDetails = await this.userDAO.getClientTenantDetails(cuid, tenantUid, include);

      if (!rawTenantDetails) {
        throw new NotFoundError({
          message: t('tenant.errors.notFound'),
        });
      }

      const includeAll = !include || include.includes('all');
      const includePaymentHistory = includeAll || include.includes('payments');
      const profileId = (rawTenantDetails as any).profileId?.toString();
      const userId = (rawTenantDetails as any)._id?.toString();

      if (profileId || userId) {
        const [paymentData, maintenanceStats] = await Promise.all([
          this.paymentDAO.getTenantPaymentMetrics(cuid, profileId || userId!, {
            includeHistory: includePaymentHistory,
            historyLimit: 50,
          }),
          this.maintenanceRequestDAO.getStats(cuid, { tenantUserId: userId! }),
        ]);

        rawTenantDetails.tenantMetrics = {
          totalMaintenanceRequests: maintenanceStats.total,
          currentRentStatus: rawTenantDetails.tenantMetrics?.currentRentStatus || 'no_lease',
          daysCurrentLease: rawTenantDetails.tenantMetrics?.daysCurrentLease || 0,
          totalRentPaid: paymentData.metrics.totalRentPaid,
          // The figures above are in the tenant's lease currency, taken from their first active
          // lease. Leases can differ (an NGN property may bill offline rent in USD); a tenant
          // with leases in two currencies would see the totals summed under the first one.
          currency: rawTenantDetails.tenantInfo?.activeLeases?.[0]?.currency,
          onTimePaymentRate: paymentData.metrics.onTimePaymentRate,
          averagePaymentDelay: paymentData.metrics.averagePaymentDelay,
        };

        if (includePaymentHistory) {
          rawTenantDetails.tenantInfo.paymentHistory = paymentData.payments;
        }
      }

      await this.signAvatars([(rawTenantDetails as any).avatar]);
      const transformedResponse: import('@interfaces/user.interface').IClientTenantDetails = {
        profile: {
          firstName: (rawTenantDetails as any).firstName || '',
          lastName: (rawTenantDetails as any).lastName || '',
          fullName: (rawTenantDetails as any).fullName || '',
          displayName: (rawTenantDetails as any).displayName || '',
          avatar: (rawTenantDetails as any).avatar?.url || '',
          phoneNumber: (rawTenantDetails as any).phoneNumber || '',
          email: (rawTenantDetails as any).email || '',
          pendingEmail: (rawTenantDetails as any).pendingEmail || null,
          location: (rawTenantDetails as any).location || '',
          dob: (rawTenantDetails as any).dob || null,
          headline: (rawTenantDetails as any).headline || '',
          bio: (rawTenantDetails as any).bio || '',
          settings: (rawTenantDetails as any).settings || {},
          policies: (rawTenantDetails as any).policies || {},
          roles: ['tenant'],
          uid: (rawTenantDetails as any).uid || '',
          id:
            (rawTenantDetails as any).profileId?.toString() ||
            (rawTenantDetails as any)._id?.toString() ||
            '',
          isActive: (rawTenantDetails as any).isActive ?? true,
          userType: 'tenant' as const,
        },
        status: (rawTenantDetails as any).isConnected ? ('Active' as const) : ('Inactive' as const),
        userType: 'tenant' as const,
        roles: ['tenant'],
        tenantInfo: rawTenantDetails.tenantInfo,
        tenantMetrics: rawTenantDetails.tenantMetrics,
        isFormerTenant: (rawTenantDetails as any).isFormerTenant ?? false,
        joinedDate: (rawTenantDetails as any).joinedDate || (rawTenantDetails as any).createdAt,
      };

      this.log.info(
        {
          cuid,
          tenantUid,
          hasActiveLeases: !!transformedResponse.tenantInfo.activeLeases?.length,
        },
        'Tenant details retrieved'
      );

      return {
        success: true,
        data: transformedResponse,
        message: t('tenant.success.detailsRetrieved'),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          tenantUid,
          error: error.message || error,
        },
        'Error getting client tenant details'
      );
      throw error;
    }
  }

  /**
   * Get tenant user information (general user view)
   * Returns the same user detail structure as employees/vendors but validates tenant role
   * @param cuid - Client unique identifier
   * @param uid - Tenant user unique identifier
   * @param context - Request context
   * @returns Promise resolving to tenant user information
   */
  /**
   * Tenant user ids with an active lease on a property the staff member is assigned to or
   * manages — the tenants a maintenance or security staff member may look up.
   */
  async getTenantIdsOnAssignedProperties(cuid: string, staffUserId: string): Promise<string[]> {
    const staffId = new Types.ObjectId(staffUserId);
    const { items: properties } = await this.propertyDAO.list(
      { cuid, deletedAt: null, $or: [{ assignedStaff: staffId }, { managedBy: staffId }] },
      { limit: 1000, projection: { _id: 1 } },
      true
    );
    if (properties.length === 0) return [];

    const { items: leases } = await this.leaseDAO.list(
      {
        cuid,
        'property.id': { $in: properties.map((property) => property._id) },
        status: LeaseStatus.ACTIVE,
        deletedAt: null,
      },
      { limit: 1000, projection: { tenantId: 1 } },
      true
    );
    return [...new Set(leases.map((lease) => lease.tenantId.toString()))];
  }

  async getTenantUserInfo(
    cuid: string,
    uid: string,
    context: IRequestContext
  ): Promise<ISuccessReturnData<any>> {
    try {
      if (!cuid || !uid) {
        throw new BadRequestError({
          message: t('client.errors.missingParameters'),
        });
      }

      const currentUser = context.currentuser!;
      const result = await this.getClientUserInfo(cuid, uid, currentUser);

      // Maintenance/security staff may only open tenants on properties they are assigned to
      if (context.tenantDirectoryScope === 'assigned') {
        const allowedIds = await this.getTenantIdsOnAssignedProperties(cuid, currentUser.sub);
        const tenantUser = await this.userDAO.getUserByUId(uid);
        if (!tenantUser || !allowedIds.includes(tenantUser._id.toString())) {
          throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Tenant' }) });
        }
      }

      // If the user is not a tenant, throw an error
      if (result.data.profile?.userType !== 'tenant') {
        throw new BadRequestError({
          message: t('tenant.errors.notTenant'),
        });
      }

      return result;
    } catch (error) {
      this.log.error(
        {
          cuid,
          uid,
          error: error.message || error,
        },
        'Error getting client tenant info'
      );
      throw error;
    }
  }

  /**
   * Get tenant statistics wrapper method
   * @param cuid - Client unique identifier
   * @param currentUser - Current user context
   * @returns Promise resolving to tenant statistics
   */
  async getTenantsStats(
    cuid: string,
    currentUser?: ICurrentUser
  ): Promise<ISuccessReturnData<any>> {
    try {
      // Leverage the existing getTenantStats method
      return await this.getTenantStats(cuid, undefined, currentUser);
    } catch (error) {
      this.log.error(
        {
          cuid,
          error: error.message || error,
        },
        'Error getting tenants stats'
      );
      throw error;
    }
  }

  /**
   * Update tenant profile information
   * @param cuid - Client unique identifier
   * @param uid - Tenant user unique identifier
   * @param updateData - Data to update
   * @param context - Request context
   * @returns Promise resolving to success response
   */
  async updateTenantProfile(
    cuid: string,
    uid: string,
    updateData: any,
    context: IRequestContext
  ): Promise<ISuccessReturnData<any>> {
    try {
      if (!cuid || !uid) {
        throw new BadRequestError({
          message: t('client.errors.missingParameters'),
        });
      }

      const currentUser = context.currentuser!;

      // Validate user exists and is a tenant
      const user = await this.userDAO.getUserByUId(uid, {
        populate: [{ path: 'profile' }],
      });

      if (!user) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
      }

      // Check if user is connected to this client
      const clientConnection = user.cuids?.find((c: any) => c.cuid === cuid);
      if (!clientConnection || !clientConnection.isConnected) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
      }

      // Verify user is a tenant
      if (!clientConnection.roles.includes('tenant')) {
        throw new BadRequestError({
          message: t('tenant.errors.notTenant'),
        });
      }

      // Check permissions
      const canAccess = await this.permissionService.canAccessResource(
        currentUser,
        PermissionResource.USER,
        PermissionAction.UPDATE,
        user
      );
      if (!canAccess) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'update',
            resource: 'tenant',
          }),
        });
      }

      // No location lock here: only the account owner's location routes payments, and the
      // owner is never the tenant being edited.

      // Update profile data
      const profileUpdateFields: Record<string, any> = {};

      if (updateData.personalInfo) {
        // Login email changes go through requestEmailChange (verified), never through this edit
        const { email: _ignoredEmail, ...personalInfo } = updateData.personalInfo;
        for (const [key, value] of Object.entries(personalInfo)) {
          profileUpdateFields[`personalInfo.${key}`] = value;
        }
      }

      if (updateData.contactInfo) {
        for (const [key, value] of Object.entries(updateData.contactInfo)) {
          profileUpdateFields[`contactInfo.${key}`] = value;
        }
      }

      if (updateData.tenantInfo) {
        // Only update non-lease fields for now
        const { activeLease, ...allowedTenantInfo } = updateData.tenantInfo;
        for (const [key, value] of Object.entries(allowedTenantInfo)) {
          profileUpdateFields[`tenantInfo.${key}`] = value;
        }
      }

      if (Object.keys(profileUpdateFields).length > 0 && user.profile) {
        await this.profileDAO.updateById(user.profile._id.toString(), {
          $set: profileUpdateFields,
        });
      }

      // Invalidate caches
      await this.userCache.invalidateUserDetail(cuid, uid);
      await this.userCache.invalidateUserLists(cuid);

      this.log.info({ cuid, uid }, 'Tenant profile updated');

      return {
        success: true,
        data: { uid },
        message: t('tenant.success.profileUpdated'),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          uid,
          error: error.message || error,
        },
        'Error updating tenant profile'
      );
      throw error;
    }
  }

  /**
   * Archive (soft delete) a user with comprehensive cleanup
   * Handles:
   * - Property management reassignment to supervisor
   * - Primary vendor account cleanup (archives linked vendor accounts)
   * - User disconnection from client
   * - Cache invalidation
   *
   * Note: Does not currently reassign active leases or maintenance requests.
   * The offboarding flow handles lease termination separately.
   *
   * @param cuid - Client unique identifier
   * @param uid - User unique identifier
   * @param currentUser - Current user context
   * @returns Promise resolving to success response with archival summary
   */
  async archiveUser(
    cuid: string,
    uid: string,
    currentUser: ICurrentUser
  ): Promise<ISuccessReturnData<any>> {
    try {
      if (!cuid || !uid) {
        throw new BadRequestError({
          message: t('client.errors.missingParameters'),
        });
      }

      // Get user with full profile
      const user = await this.userDAO.getUserByUId(uid, {
        populate: [{ path: 'profile' }],
      });

      if (!user) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
      }

      // Check permissions
      const canAccess = await this.permissionService.canAccessResource(
        currentUser,
        PermissionResource.USER,
        PermissionAction.READ,
        user
      );
      if (!canAccess) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'delete',
            resource: 'user',
          }),
        });
      }

      // Prevent archiving self
      if (uid === currentUser.uid) {
        throw new BadRequestError({
          message: t('client.errors.cannotArchiveSelf'),
        });
      }

      // Prevent deleting account owner
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      if (client.accountAdmin.toString() === user._id.toString()) {
        throw new BadRequestError({
          message: t('client.errors.cannotDeleteAccountOwner'),
          details: {
            isAccountOwner: true,
            suggestedActions: ['transfer_ownership', 'close_account'],
          },
        } as any);
      }

      const clientConnection = user.cuids?.find((c: any) => c.cuid === cuid);
      if (!clientConnection) {
        throw new NotFoundError({ message: t('client.errors.userNotFoundInClient') });
      }

      const roles: string[] = clientConnection.roles || [];
      const archivalSummary: any = {
        uid,
        archivedAt: new Date(),
        archivedBy: currentUser.uid,
        actions: [],
      };

      // Check for active leases if user is a tenant
      if (roles.includes('tenant')) {
        this.log.info({ uid, cuid }, 'Checking for active leases before archiving tenant');

        const now = new Date();
        const activeLeasesResult = await this.leaseDAO.list({
          tenantId: user._id,
          cuid: cuid,
          deletedAt: null,
          endDate: { $gte: now },
        });

        const activeLeases = activeLeasesResult.items || [];

        if (activeLeases.length > 0) {
          this.log.warn(
            {
              uid,
              cuid,
              activeLeaseCount: activeLeases.length,
            },
            'Cannot archive tenant with active leases'
          );

          throw new BadRequestError({
            message: t('user.errors.cannotArchiveTenantWithActiveLeases', {
              count: activeLeases.length,
            }),
          });
        }
      }

      // Check for active tenants if user is a PM/admin/manager
      const PM_ROLES = ['super-admin', 'admin', 'manager'];
      if (roles.some((r) => PM_ROLES.includes(r))) {
        const managedPropsForGuard = await this.propertyDAO.getPropertiesByClientId(
          cuid,
          { managedBy: user._id.toString(), deletedAt: null },
          { limit: 1000 }
        );

        if (managedPropsForGuard.items.length > 0) {
          const propertyIds = managedPropsForGuard.items.map((p: any) => p._id);
          const activeTenantLeases = await this.leaseDAO.list(
            {
              cuid,
              'property.id': { $in: propertyIds },
              status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE] },
              deletedAt: null,
            },
            {},
            true
          );

          if (activeTenantLeases.items.length > 0) {
            throw new BadRequestError({
              message: t('user.errors.cannotArchiveManagerWithActiveLeases', {
                count: activeTenantLeases.items.length,
              }),
            });
          }
        }
      }

      const managedProperties = await this.propertyDAO.getPropertiesByClientId(
        cuid,
        { managedBy: user._id.toString(), deletedAt: null },
        { limit: 1000 }
      );

      if (managedProperties.items.length > 0) {
        this.log.info(
          {
            uid,
            propertyCount: managedProperties.items.length,
          },
          'User manages properties, attempting reassignment'
        );

        // Get user's supervisor
        const supervisorId = await this.getUserSupervisor(user._id.toString(), cuid);

        if (supervisorId) {
          // Reassign all properties to supervisor
          for (const property of managedProperties.items) {
            await this.propertyDAO.updateById(property._id.toString(), {
              managedBy: new Types.ObjectId(supervisorId),
            });
          }

          archivalSummary.actions.push({
            action: 'properties_reassigned',
            count: managedProperties.items.length,
            reassignedTo: supervisorId,
          });

          this.log.info(
            {
              uid,
              supervisorId,
              propertyCount: managedProperties.items.length,
            },
            'Properties reassigned to supervisor'
          );
        } else {
          // No supervisor found - properties need manual reassignment
          this.log.warn(
            {
              uid,
              propertyCount: managedProperties.items.length,
            },
            'No supervisor found for user with managed properties'
          );

          archivalSummary.actions.push({
            action: 'properties_require_manual_reassignment',
            count: managedProperties.items.length,
            warning: 'No supervisor found - properties need manual reassignment',
          });
        }
      }

      // Remove archived user from assignedStaff on all properties
      const pullResult = await this.propertyDAO.updateMany(
        { cuid, assignedStaff: user._id },
        { $pull: { assignedStaff: user._id } }
      );
      if (pullResult.modifiedCount > 0) {
        archivalSummary.actions.push({
          action: 'removed_from_assigned_staff',
          count: pullResult.modifiedCount,
        });
      }

      if (roles.includes(IUserRole.VENDOR as string) && !clientConnection.linkedVendorUid) {
        // This is a primary vendor - need to archive linked accounts
        try {
          const vendor = await this.vendorService.getVendorByUserId(user._id.toString());

          if (vendor && vendor.vuid) {
            // Get all linked vendor users
            const linkedUsers = await this.userDAO.getLinkedVendorUsers(vendor.vuid, cuid);

            if (linkedUsers.items.length > 0) {
              this.log.info(
                {
                  uid,
                  vendorId: vendor.vuid,
                  linkedAccountCount: linkedUsers.items.length,
                },
                'Queueing background disconnect for linked vendor team members'
              );

              const companyName =
                client.displayName ||
                (client as any).companyProfile?.legalEntityName ||
                'your account';

              const userQueue = this.queueFactory.getQueue('userQueue') as UserQueue;
              await userQueue.addVendorTeamDisconnectJob({
                primaryVendorUserId: user._id.toString(),
                vuid: vendor.vuid,
                vendorId: vendor._id.toString(),
                cuid,
                clientId: client._id.toString(),
                companyName,
              });

              archivalSummary.actions.push({
                action: 'linked_vendor_accounts_queued_for_disconnect',
                count: linkedUsers.items.length,
                vendorId: vendor.vuid,
              });
            }

            // Disconnect vendor from this client in the Vendor document
            await this.vendorService.disconnectFromClient(vendor._id.toString(), cuid);

            // Note: Vendor entity itself is not deleted, just marked inactive via user deletion
            archivalSummary.actions.push({
              action: 'primary_vendor_archived',
              vendorId: vendor.vuid,
            });
          }
        } catch (error) {
          this.log.error(
            {
              uid,
              error: error.message || error,
            },
            'Error handling vendor account cleanup'
          );
          // Continue with user archival even if vendor cleanup fails
        }
      }

      // Check if user belongs to multiple clients
      const activeConnections = user.cuids?.filter((c: any) => c.isConnected) || [];
      const isMultiTenantUser = activeConnections.length > 1;

      if (isMultiTenantUser) {
        this.log.info(
          {
            uid,
            cuid,
            totalClients: activeConnections.length,
            otherClients: activeConnections
              .filter((c: any) => c.cuid !== cuid)
              .map((c: any) => c.cuid),
          },
          'User belongs to multiple clients, performing soft disconnect only'
        );

        archivalSummary.actions.push({
          action: 'multi_tenant_soft_disconnect',
          message: `User disconnected from this client but remains active in ${activeConnections.length - 1} other client(s)`,
        });

        // Don't set global deletedAt or isActive flags
        // Only disconnect from THIS client
      } else {
        this.log.info(
          {
            uid,
            cuid,
          },
          'User belongs to single client, performing disconnect'
        );

        // No global deletion - preserve data for compliance/audit
        // The isConnected: false flag below is sufficient to block access
        archivalSummary.actions.push({
          action: 'single_client_disconnect',
          message: 'User disconnected from their only client (data preserved for audit)',
        });
      }

      // Build the disconnect $set — add former-tenant metadata when applicable
      const disconnectFields: Record<string, any> = {
        'cuids.$[elem].isConnected': false,
      };

      if (roles.includes('tenant')) {
        const lastLeaseResult = await this.leaseDAO.list(
          {
            cuid,
            tenantId: user._id,
            status: {
              $in: [LeaseStatus.EXPIRED, LeaseStatus.TERMINATED, LeaseStatus.CANCELLED],
            },
            deletedAt: null,
          },
          { sort: { 'duration.endDate': -1 }, limit: 1 }
        );
        disconnectFields['cuids.$[elem].isFormerTenant'] = true;
        disconnectFields['cuids.$[elem].leaseExpiredAt'] =
          (lastLeaseResult.items[0] as any)?.duration?.endDate || new Date();
      }

      // Disconnect from THIS client (happens for both multi-tenant and single-tenant)
      await this.userDAO.updateById(user._id.toString(), { $set: disconnectFields }, {
        arrayFilters: [{ 'elem.cuid': cuid }],
      } as any);

      await this.userCache.invalidateUserDetail(cuid, uid);
      await this.userCache.invalidateUserLists(cuid);

      // Emit event for subscription seat tracking (employee roles only)
      const EMPLOYEE_ROLES = ['super-admin', 'admin', 'manager', 'staff'];
      const isEmployee = roles.some((role) => EMPLOYEE_ROLES.includes(role));

      this.emitterService.emit(EventTypes.USER_ARCHIVED, {
        userId: user._id.toString(),
        cuid,
        roles,
        archivedBy: currentUser.uid,
        createdAt: new Date(),
      });

      this.emitterService.emit(EventTypes.USER_DISCONNECTED, {
        disconnectedBy: currentUser.sub,
        userId: user._id.toString(),
        uid: user.uid,
        cuid,
      });

      if (isEmployee) {
        this.log.info({ uid, cuid, roles }, 'USER_ARCHIVED event emitted for seat tracking');
      }

      // Send disconnection notification to the affected user
      try {
        const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
        emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_DISCONNECTED_JOB, {
          to: user.email,
          subject: 'Your Account Connection Has Been Removed',
          emailType: MailType.ACCOUNT_DISCONNECTED,
          client: { cuid, id: client._id.toString() },
          data: {
            fullname: user.fullname || user.email,
            companyName:
              client.displayName ||
              (client as any).companyProfile?.legalEntityName ||
              'your account',
            disconnectedAt: new Date().toLocaleDateString('en-US', {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
            }),
            roles: roles.join(', '),
          },
        });
      } catch (emailError) {
        this.log.error({ uid, error: emailError }, 'Failed to queue disconnection email');
      }

      return {
        success: true,
        data: archivalSummary,
        message: t('common.success.archived', { resource: 'User' }),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          uid,
          error: error.message || error,
        },
        'Error archiving user'
      );
      throw error;
    }
  }

  /**
   * Deactivate (soft delete) a tenant
   * Handles:
   * - Soft delete user with deletedAt timestamp
   * - Mark user as inactive
   * - Disconnect tenant from client
   * - Cache invalidation
   *
   * Note: Already checks for active leases and prevents deactivation if found.
   * Does not currently check for pending maintenance/service requests.
   *
   * @param cuid - Client unique identifier
   * @param uid - User unique identifier (tenant)
   * @param context - Request context with current user
   * @returns Promise resolving to success response with deactivation summary
   */
  async deactivateTenant(
    cuid: string,
    uid: string,
    context: IRequestContext
  ): Promise<ISuccessReturnData<any>> {
    try {
      if (!cuid || !uid) {
        throw new BadRequestError({
          message: t('client.errors.missingParameters'),
        });
      }

      const user = await this.userDAO.getUserByUId(uid, {
        populate: [{ path: 'profile' }],
      });

      if (!user) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
      }

      const clientConnection = user.cuids?.find((c: any) => c.cuid === cuid);
      if (!clientConnection) {
        throw new NotFoundError({ message: t('client.errors.userNotFoundInClient') });
      }

      const roles: string[] = clientConnection.roles || [];

      if (!roles.includes('tenant')) {
        throw new BadRequestError({
          message: t('user.errors.notATenant'),
        });
      }

      const canAccess = await this.permissionService.canAccessResource(
        context.currentuser,
        PermissionResource.USER,
        PermissionAction.READ,
        user
      );
      if (!canAccess) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions', {
            action: 'deactivate',
            resource: 'tenant',
          }),
        });
      }

      if (uid === context.currentuser.uid) {
        throw new BadRequestError({
          message: t('user.errors.cannotDeactivateSelf'),
        });
      }

      const deactivationSummary: any = {
        uid,
        deactivatedAt: new Date(),
        deactivatedBy: context.currentuser.uid,
        actions: [],
      };

      const activeLeases = await this.leaseDAO.getActiveLeaseByTenant(cuid, uid);
      if (activeLeases?.status === 'active') {
        throw new BadRequestError({
          message: t('user.errors.cannotDeactivateTenantWithActiveLeases'),
        });
      }

      // Look up the most recent ended lease so we can record when the tenant's lease expired
      const lastLeaseResult = await this.leaseDAO.list(
        {
          cuid,
          tenantId: user._id,
          status: {
            $in: [LeaseStatus.EXPIRED, LeaseStatus.TERMINATED, LeaseStatus.CANCELLED],
          },
          deletedAt: null,
        },
        { sort: { 'duration.endDate': -1 }, limit: 1 }
      );
      const leaseExpiredAt = (lastLeaseResult.items[0] as any)?.duration?.endDate || new Date();

      // 1. Disconnect tenant from this client (per-client only — no global soft delete,
      //    so the re-invite flow can find and reconnect the same user account)
      await this.userDAO.updateById(
        user._id.toString(),
        {
          $set: {
            'cuids.$[elem].isConnected': false,
            'cuids.$[elem].isFormerTenant': true,
            'cuids.$[elem].leaseExpiredAt': leaseExpiredAt,
          },
        },
        {
          arrayFilters: [{ 'elem.cuid': cuid }],
        } as any
      );

      deactivationSummary.actions.push({
        action: 'tenant_disconnected_from_client',
        cuid,
        isFormerTenant: true,
        leaseExpiredAt,
        timestamp: new Date(),
      });

      // 3. Invalidate caches
      await this.userCache.invalidateUserDetail(cuid, uid);
      await this.userCache.invalidateUserLists(cuid);

      this.emitterService.emit(EventTypes.USER_DISCONNECTED, {
        disconnectedBy: context.currentuser.sub,
        userId: user._id.toString(),
        uid: user.uid,
        cuid,
      });

      this.log.info(
        {
          cuid,
          uid,
          deactivatedBy: context.currentuser.uid,
          summary: deactivationSummary,
        },
        'Tenant deactivated successfully'
      );

      return {
        success: true,
        data: deactivationSummary,
        message: t('user.success.tenantDeactivated'),
      };
    } catch (error) {
      this.log.error(
        {
          cuid,
          uid,
          error: error.message || error,
        },
        'Error deactivating tenant'
      );
      throw error;
    }
  }

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.LEASE_EXPIRED, this.handleLeaseExpired.bind(this));
  }

  private async handleLeaseExpired(payload: LeaseExpiredPayload): Promise<void> {
    const { tenantId, cuid, expiredAt } = payload;
    try {
      // Guard: if tenant has any ongoing lease (including drafts in preparation), skip deactivation
      const ongoingLeases = await this.leaseDAO.list({
        tenantId: new Types.ObjectId(tenantId),
        cuid,
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.PENDING_SIGNATURE, LeaseStatus.DRAFT] },
        deletedAt: null,
      });

      if ((ongoingLeases as any).items?.length > 0) {
        this.log.info(
          { tenantId, cuid },
          'Tenant has ongoing leases — skipping former tenant transition'
        );
        return;
      }

      await this.userDAO.update(
        { _id: new Types.ObjectId(tenantId), 'cuids.cuid': cuid },
        {
          $set: {
            'cuids.$.isFormerTenant': true,
            'cuids.$.leaseExpiredAt': expiredAt,
            'cuids.$.pendingDeactivation': true,
            'cuids.$.deactivateAfter': 'inspection',
          },
        }
      );

      const user = await this.userDAO.getUserById(tenantId);
      if (user) await this.userCache.invalidateUserDetail(cuid, user.uid);

      this.log.info(
        { tenantId, cuid },
        'Tenant marked for deferred deactivation (pending inspection)'
      );
    } catch (error) {
      this.log.error({ error, tenantId, cuid }, 'Error handling lease expired event');
    }
  }

  /**
   * Removes signups whose email was never confirmed — mostly bots and typos. They hold no data
   * (the person never logged in or gave consent), and removing them frees the email for a real
   * signup. These are hard deletes on purpose: the unique email index would keep blocking the
   * address after a soft delete. Accounts that somehow have properties are always kept.
   */
  private async deleteUnactivatedSignups(): Promise<void> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - UNACTIVATED_SIGNUP_DAYS);

    try {
      const { items: signups } = await this.userDAO.list(
        {
          isActive: false,
          'consent.acceptedOn': null,
          createdAt: { $lt: cutoff },
        },
        { limit: UNACTIVATED_SIGNUP_BATCH_SIZE, projection: { _id: 1, email: 1 } }
      );
      if (signups.length === UNACTIVATED_SIGNUP_BATCH_SIZE) {
        // The rest are picked up on the following nights
        this.log.warn(
          { batchSize: UNACTIVATED_SIGNUP_BATCH_SIZE },
          'Unactivated signup cleanup batch is full; more remain'
        );
      }

      let removed = 0;
      for (const user of signups) {
        try {
          const client = await this.clientDAO.findFirst({ accountAdmin: user._id });
          if (client && (await this.propertyDAO.countDocuments({ cuid: client.cuid })) > 0) {
            continue;
          }
          if (client?.subscription) {
            await this.subscriptionDAO.deleteItem({ _id: client.subscription });
          }
          if (client) await this.clientDAO.deleteItem({ _id: client._id });
          await this.profileDAO.deleteItem({ user: user._id });
          // The user goes last, so a failure part-way is picked up again on the next run
          await this.userDAO.deleteItem({ _id: user._id });
          removed++;
        } catch (error) {
          this.log.error(
            { error, userId: user._id.toString() },
            'Failed to remove unactivated signup'
          );
        }
      }

      if (removed > 0) this.log.info({ removed }, 'Removed unactivated signups');
    } catch (error) {
      this.log.error({ error }, 'Error in deleteUnactivatedSignups cron');
    }
  }

  /**
   * Safety-net cron: auto-deactivate tenants stuck in pendingDeactivation for 30+ days
   * (e.g. if PM never closes the move-out inspection).
   */
  private async autoDeactivateStaleTenants(): Promise<void> {
    try {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      // $elemMatch: both conditions must hold on the same client connection
      const staleTenants = iterateInPages<IUserDocument>(this.userDAO, {
        cuids: {
          $elemMatch: { pendingDeactivation: true, leaseExpiredAt: { $lt: thirtyDaysAgo } },
        },
      });

      for await (const user of staleTenants) {
        for (const conn of user.cuids || []) {
          if (
            conn.pendingDeactivation &&
            conn.leaseExpiredAt &&
            conn.leaseExpiredAt < thirtyDaysAgo
          ) {
            await this.userDAO.update(
              { _id: user._id, 'cuids.cuid': conn.cuid },
              {
                $set: {
                  'cuids.$.isConnected': false,
                  'cuids.$.pendingDeactivation': false,
                },
              }
            );

            this.log.info(
              {
                userId: user._id.toString(),
                cuid: conn.cuid,
              },
              'Auto-deactivated stale tenant (30-day safety net)'
            );

            if (user.uid) {
              await this.userCache?.invalidateUserDetail(conn.cuid, user.uid);
            }
          }
        }
      }
    } catch (error) {
      this.log.error({ error }, 'Error in autoDeactivateStaleTenants cron');
    }
  }
}
