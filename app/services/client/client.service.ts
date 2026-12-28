import Logger from 'bunyan';
import { t } from '@shared/languages';
import ProfileDAO from '@dao/profileDAO';
import { EmailQueue } from '@queues/index';
import { envVariables } from '@shared/config';
import { QueueFactory } from '@services/queue';
import { AuthCache } from '@caching/auth.cache';
import { UserCache } from '@caching/user.cache';
import { S3Service } from '@services/fileUpload/awsS3';
import { FinancialCalculator } from '@utils/financial';
import { SSEService } from '@services/sse/sse.service';
import { ClientValidations } from '@shared/validations';
import { EventEmitterService } from '@services/eventEmitter';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { EmployeeDepartment } from '@interfaces/profile.interface';
import { IUserDocument, ICurrentUser } from '@interfaces/user.interface';
import { PermissionService } from '@services/permission/permission.service';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { FeatureFlagService } from '@services/featureFlag/featureFlag.service';
import { IIdentitySessionResponse } from '@interfaces/paymentGateway.interface';
import { SubscriptionService } from '@services/subscription/subscription.service';
import { NotificationService } from '@services/notification/notification.service';
import { createSafeMongoUpdate, getRequestDuration, createLogger } from '@utils/index';
import { SUPER_ADMIN_ONLY_CLIENT_FIELDS, hasValueAtPath, JOB_NAME } from '@utils/index';
import { PaymentGatewayService } from '@services/paymentGateway/paymentGateway.service';
import { subscriptionPlanConfig } from '@services/subscription/subscription_plans.config';
import { BadRequestError, ForbiddenError, NotFoundError } from '@shared/customErrors/index';
import {
  ITenantFeatureSettings,
  IClientDocument,
  IClientStats,
} from '@interfaces/client.interface';
import {
  IUserRoleType,
  RoleHelpers,
  ROLE_GROUPS,
  IUserRole,
  ROLES,
} from '@shared/constants/roles.constants';
import {
  NotificationPriorityEnum,
  NotificationTypeEnum,
  RecipientTypeEnum,
} from '@interfaces/notification.interface';
import {
  PermissionResource,
  ISuccessReturnData,
  PermissionAction,
  IRequestContext,
  MailType,
} from '@interfaces/utils.interface';
import {
  PaymentProcessorDAO,
  SubscriptionDAO,
  PropertyUnitDAO,
  PropertyDAO,
  ClientDAO,
  VendorDAO,
  UserDAO,
} from '@dao/index';
import {
  PaymentDisputeReversalFailedPayload,
  PaymentProcessorVerifiedPayload,
  PaymentDisputeCreatedPayload,
  PaymentDisputeLostPayload,
  PaymentDisputeWonPayload,
  EventTypes,
} from '@interfaces/events.interface';

/** Roles a manager can move an employee between (the account owner's super-admin is fixed). */
const CHANGEABLE_EMPLOYEE_ROLES = [IUserRole.ADMIN, IUserRole.MANAGER, IUserRole.STAFF];
const EMPLOYEE_ROLE_SET = new Set<IUserRole>([IUserRole.SUPER_ADMIN, ...CHANGEABLE_EMPLOYEE_ROLES]);

interface IConstructor {
  paymentGatewayService: PaymentGatewayService;
  paymentProcessorDAO: PaymentProcessorDAO;
  subscriptionService: SubscriptionService;
  notificationService: NotificationService;
  featureFlagService: FeatureFlagService;
  permissionService: PermissionService;
  emitterService: EventEmitterService;
  subscriptionDAO: SubscriptionDAO;
  propertyUnitDAO: PropertyUnitDAO;
  queueFactory: QueueFactory;
  propertyDAO: PropertyDAO;
  profileDAO: ProfileDAO;
  sseService: SSEService;
  s3Service: S3Service;
  vendorDAO: VendorDAO;
  clientDAO: ClientDAO;
  authCache: AuthCache;
  userCache: UserCache;
  userDAO: UserDAO;
}

export class ClientService {
  private readonly log: Logger;
  private readonly clientDAO: ClientDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly vendorDAO: VendorDAO;
  private readonly userDAO: UserDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly authCache: AuthCache;
  private readonly userCache: UserCache;
  private readonly sseService: SSEService;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly subscriptionService: SubscriptionService;
  private readonly notificationService: NotificationService;
  private readonly emitterService: EventEmitterService;
  private readonly paymentGatewayService: PaymentGatewayService;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly featureFlagService: FeatureFlagService;
  private readonly permissionService: PermissionService;
  private readonly queueFactory: QueueFactory;
  private readonly s3Service: S3Service;

  constructor({
    s3Service,
    clientDAO,
    propertyDAO,
    propertyUnitDAO,
    vendorDAO,
    userDAO,
    profileDAO,
    authCache,
    userCache,
    sseService,
    subscriptionDAO,
    subscriptionService,
    notificationService,
    featureFlagService,
    permissionService,
    emitterService,
    paymentGatewayService,
    paymentProcessorDAO,
    queueFactory,
  }: IConstructor) {
    this.s3Service = s3Service;
    this.log = createLogger('ClientService');
    this.clientDAO = clientDAO;
    this.propertyDAO = propertyDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.vendorDAO = vendorDAO;
    this.emitterService = emitterService;
    this.userDAO = userDAO;
    this.profileDAO = profileDAO;
    this.authCache = authCache;
    this.userCache = userCache;
    this.sseService = sseService;
    this.subscriptionDAO = subscriptionDAO;
    this.notificationService = notificationService;
    this.subscriptionService = subscriptionService;
    this.paymentGatewayService = paymentGatewayService;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.featureFlagService = featureFlagService;
    this.permissionService = permissionService;
    this.queueFactory = queueFactory;
  }

  async updateClientDetails(
    cxt: IRequestContext,
    updateData: Partial<IClientDocument>
  ): Promise<ISuccessReturnData<IClientDocument>> {
    const currentuser = cxt.currentuser!;
    const start = process.hrtime.bigint();
    const { cuid } = cxt.request.params;

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error(
        {
          cuid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          data: JSON.stringify(updateData),
          duration: getRequestDuration(start).durationInMs,
        },
        t('common.errors.notFound', { resource: 'Client' })
      );
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    await this.assertCanUpdateRestrictedClientFields(currentuser, updateData);

    // ── Immutable field guard: block changes once payment infrastructure exists ──
    // Locked fields must not be sent at all (even unchanged); the UI omits them from the payload.
    const processor = await this.paymentProcessorDAO.findClientProcessor(cuid);
    if (processor) {
      const locked: string[] = [];
      if (updateData.companyProfile?.companyAddress !== undefined) locked.push('company address');
      if (updateData.companyProfile?.legalEntityName !== undefined)
        locked.push('legal entity name');
      if (updateData.companyProfile?.registrationNumber !== undefined)
        locked.push('registration number');
      if (updateData.settings?.defaultCurrency !== undefined) locked.push('default currency');
      if ((updateData as any).accountType !== undefined) locked.push('account type');

      if (locked.length > 0) {
        throw new BadRequestError({
          message: t('client.errors.immutableFieldLocked'),
        });
      }
    }

    const validationErrors: string[] = [];
    let requiresReVerification = false;

    const isValidEmail = (email: string): boolean => {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      return emailRegex.test(email);
    };

    if (updateData.dataProcessingConsent === false) {
      requiresReVerification = true;
    }

    if (updateData.companyProfile) {
      if (
        updateData.companyProfile.companyEmail &&
        !isValidEmail(updateData.companyProfile.companyEmail)
      ) {
        validationErrors.push(t('client.validation.invalidEmailFormat'));
      }

      if (
        updateData.companyProfile.legalEntityName &&
        updateData.companyProfile.legalEntityName !== client.companyProfile?.legalEntityName
      ) {
        requiresReVerification = true;
      }
      if (
        updateData.companyProfile.registrationNumber &&
        updateData.companyProfile.registrationNumber !== client.companyProfile?.registrationNumber
      ) {
        requiresReVerification = true;
      }
    }

    if (updateData.displayName) {
      if (updateData.displayName.trim().length === 0) {
        validationErrors.push(t('client.validation.displayNameEmpty'));
      }
      if (updateData.displayName !== client.displayName) {
        requiresReVerification = true;
      }
    }

    if (requiresReVerification) {
      updateData.isVerified = false;
    }

    if (client.accountType?.isEnterpriseAccount) {
      const mergedCompanyProfile = {
        ...client.companyProfile,
        ...updateData.companyProfile,
      };

      try {
        ClientValidations.enterpriseValidation.parse({
          companyProfile: mergedCompanyProfile,
        });
      } catch (error: any) {
        const enterpriseErrors: string[] = [];
        if (error.issues) {
          error.issues.forEach((err: any) => {
            enterpriseErrors.push(err.message);
          });
        }

        if (enterpriseErrors.length > 0) {
          throw new BadRequestError({
            message: t('client.errors.enterpriseProfileIncomplete'),
          });
        }
      }
    }

    const changedFields = Object.keys(updateData);
    this.log.info(
      {
        cuid,
        userId: currentuser.sub,
        requestId: cxt.requestId,
        changedFields: JSON.stringify(changedFields),
        requiresReVerification,
      },
      t('client.logging.validationCompleted')
    );

    if (validationErrors.length > 0) {
      this.log.error(
        {
          cuid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          validationErrors,
          duration: getRequestDuration(start).durationInMs,
        },
        t('client.logging.validationFailed')
      );
      throw new BadRequestError({
        message: t('common.errors.validationFailed'),
        errorInfo: { validationErrors },
      });
    }

    const session = await this.clientDAO.startSession();
    const result = await this.clientDAO.withTransaction(session, async (session) => {
      delete updateData.accountAdmin;
      delete updateData.accountType;
      delete updateData.isVerified;
      delete updateData.cuid;
      const updatedClient = await this.clientDAO.updateById(
        client._id.toString(),
        {
          // Dot-notation paths so partial nested updates (e.g. one settings flag)
          // don't replace the whole settings/companyProfile subdocument.
          $set: {
            ...createSafeMongoUpdate(updateData),
            lastModifiedBy: currentuser.sub,
          },
        },
        undefined,
        session
      );
      if (!updatedClient) {
        this.log.error(
          {
            cuid,
            url: cxt.request.url,
            userId: currentuser?.sub,
            requestId: cxt.requestId,
            data: JSON.stringify(updateData),
            duration: getRequestDuration(start).durationInMs,
          },
          t('client.logging.updateFailed')
        );
        throw new BadRequestError({ message: t('client.errors.updateFailed') });
      }

      return { updatedClient };
    });

    return {
      success: true,
      data: result.updatedClient,
      message: t('common.success.updated', { resource: 'Client' }),
    };
  }

  /**
   * Callers with client:settings only (admin) may not send super-admin-only fields — present at
   * all counts, even if unchanged. Checked via client:update so role inheritance stays correct.
   */
  private async assertCanUpdateRestrictedClientFields(
    currentuser: ICurrentUser,
    updateData: Partial<IClientDocument>
  ): Promise<void> {
    const sentRestrictedFields = SUPER_ADMIN_ONLY_CLIENT_FIELDS.filter((fieldPath) =>
      hasValueAtPath(updateData, fieldPath)
    );
    if (sentRestrictedFields.length === 0) return;

    const { granted } = await this.permissionService.checkUserPermission(
      currentuser,
      PermissionResource.CLIENT,
      PermissionAction.UPDATE
    );
    if (granted) return;

    this.log.warn(
      { cuid: currentuser.client.cuid, userId: currentuser.sub, sentRestrictedFields },
      'Rejected super-admin-only client fields'
    );
    throw new ForbiddenError({
      message: t('client.errors.restrictedFieldsRequireSuperAdmin', {
        fields: sentRestrictedFields.join(', '),
      }),
    });
  }

  async getClientDetails(
    cxt: IRequestContext
  ): Promise<ISuccessReturnData<{ clientStats: IClientStats } & IClientDocument>> {
    const currentuser = cxt.currentuser!;
    const start = process.hrtime.bigint();
    const { cuid } = cxt.request.params;
    if (!cuid) {
      this.log.error(
        {
          cuid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        t('client.logging.missingParameters')
      );
      throw new BadRequestError({ message: t('client.errors.fetchFailed') });
    }

    const [client, usersResult, propertiesResult, subscription] = await Promise.all([
      this.clientDAO.getClientByCuid(cuid, {
        populate: {
          path: 'accountAdmin',
          select: 'email',
          populate: {
            path: 'profile',
            select:
              'personalInfo.firstName personalInfo.lastName personalInfo.phoneNumber personalInfo.avatar',
          },
        },
        limit: 1,
        skip: 0,
      }),
      this.userDAO.getUsersByClientId(cuid, {}, { limit: 1000, skip: 0 }),
      this.propertyDAO.countDocuments({ cuid, deletedAt: null }),
      this.subscriptionDAO.findFirst({ cuid }),
    ]);

    if (!client) {
      this.log.error(
        {
          cuid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        t('client.logging.detailsNotFound')
      );
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Client details' }),
      });
    }

    if (cuid !== currentuser.client.cuid) {
      throw new ForbiddenError({ message: t('common.errors.insufficientPermissions') });
    }

    // The bucket is private: send a short-lived signed avatar link
    const adminAvatar = (client.accountAdmin as any)?.profile?.personalInfo?.avatar;
    if (adminAvatar?.key) await this.s3Service.signFileUrls([adminAvatar]);

    const responseData: any = {
      cuid: client.cuid,
      displayName: client.displayName,
      isVerified: client.isVerified,
      accountType: {
        category:
          client.accountType.category ||
          (client.accountType.isEnterpriseAccount ? 'business' : 'individual'),
        plan: subscription?.planName || 'essential',
        billingInterval: subscription?.billingInterval || 'monthly',
      },
      accountAdmin: {
        email: (client.accountAdmin as any)?.email || '',
        id: (client.accountAdmin as any)?._id?.toString() || '',
        firstName: (client.accountAdmin as any)?.profile?.personalInfo?.firstName || '',
        lastName: (client.accountAdmin as any)?.profile?.personalInfo?.lastName || '',
        phoneNumber: (client.accountAdmin as any)?.profile?.personalInfo?.phoneNumber || '',
        avatar: (client.accountAdmin as any)?.profile?.personalInfo?.avatar || '',
      },
      settings: {
        notificationPreferences: client.settings.notificationPreferences,
        timeZone: client.settings.timeZone,
        lang: client.settings.lang,
        vendorPayoutMode: client.settings.vendorPayoutMode,
        tenantFeatures: {
          tenantPortalActive: client.settings.tenantFeatures?.tenantPortalActive ?? true,
          onlinePayments: client.settings.tenantFeatures?.onlinePayments ?? true,
          maintenanceRequests: client.settings.tenantFeatures?.maintenanceRequests ?? true,
          smsNotifications: client.settings.tenantFeatures?.smsNotifications ?? false,
          inspections: client.settings.tenantFeatures?.inspections ?? true,
          guestPass: client.settings.tenantFeatures?.guestPass ?? false,
        },
        facilityWallet: { enabled: client.settings.facilityWallet?.enabled ?? true },
      },
      clientStats: {
        totalProperties: propertiesResult,
        totalUsers: usersResult.pagination?.total || 0,
      },
      createdAt: client.createdAt,
      updatedAt: client.updatedAt,
    };

    responseData.dataProcessingConsent = client.dataProcessingConsent;
    responseData.identityVerification = client.identityVerification;

    if (client.accountType.isEnterpriseAccount && client.companyProfile) {
      responseData.companyProfile = {
        legalEntityName: client.companyProfile.legalEntityName,
        tradingName: client.companyProfile.tradingName,
        website: client.companyProfile.website,
      };
    }

    const isSuperAdmin = currentuser.client?.role === 'super-admin';
    if (isSuperAdmin && subscription) {
      const unitCount = await this.propertyUnitDAO.countDocuments({ cuid, deletedAt: null });
      const billingHistory = await this.subscriptionService.getBillingHistory(cuid);
      const config = subscriptionPlanConfig.getConfig(subscription.planName);

      responseData.subscription = {
        subscriptionId: subscription._id.toString(),
        suid: subscription.suid,
        cuid: subscription.cuid,
        planName: subscription.planName,
        status: subscription.status,
        billingInterval: subscription.billingInterval,
        totalMonthlyPrice: subscription.totalMonthlyPrice,
        nextBillingDate: subscription.endDate,
        canceledAt: subscription.canceledAt || null,
        pendingDowngradeAt: subscription.pendingDowngradeAt || null,
        currentSeats: subscription.resourceTracker.seatCount,
        currentProperties: propertiesResult,
        currentUnits: unitCount,
        seatInfo: {
          includedSeats: config.seatPricing.includedSeats,
          additionalSeats: subscription.seats.additional,
          totalAvailable: config.seatPricing.includedSeats + subscription.seats.additional,
          maxAdditionalSeats: config.seatPricing.maxAdditionalSeats,
          availableForPurchase:
            config.seatPricing.maxAdditionalSeats - subscription.seats.additional,
          additionalSeatCost: subscription.seats.additionalCost,
        },
        paymentMethod: subscription.billing?.cardLast4
          ? {
              last4: subscription.billing.cardLast4,
              brand: subscription.billing.cardBrand,
            }
          : null,
        billingHistory,
      };
    }

    return {
      success: true,
      message: t('common.success.retrieved', { resource: 'Client details' }),
      data: responseData,
    };
  }

  async assignUserRole(
    cxt: IRequestContext,
    targetUserId: string,
    role: IUserRoleType
  ): Promise<ISuccessReturnData> {
    const currentuser = cxt.currentuser!;
    const clientId = currentuser.client.cuid;

    if (!Object.values(IUserRole).includes(role as IUserRole)) {
      throw new BadRequestError({ message: t('client.errors.invalidRole') });
    }

    const user = await this.userDAO.getUserByUId(targetUserId);
    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const clientConnection = user.cuids.find((c) => c.cuid === clientId);
    if (!clientConnection) {
      throw new NotFoundError({ message: t('client.errors.userNotInClient') });
    }

    // An employee's role is replaced, not added to: the app reads primaryRole, so adding
    // "admin" next to "staff" would leave the person working as staff
    const isEmployeeRoleChange =
      CHANGEABLE_EMPLOYEE_ROLES.includes(role as IUserRole) &&
      clientConnection.roles.length > 0 &&
      clientConnection.roles.every((current) => EMPLOYEE_ROLE_SET.has(current as IUserRole));
    if (isEmployeeRoleChange) {
      await this.changeEmployeeRole(cxt, user, clientConnection.roles as IUserRole[], role);
      return {
        success: true,
        data: null,
        message: t('client.success.roleChanged', { role }),
      };
    }

    // Idempotent: if role already exists, return success without duplicating
    if (!clientConnection.roles.includes(role as IUserRole)) {
      await this.userDAO.updateById(
        user._id.toString(),
        {
          $addToSet: { 'cuids.$[elem].roles': role },
        },
        {
          arrayFilters: [{ 'elem.cuid': clientId }],
        }
      );
    }

    this.log.info(
      {
        adminId: currentuser.sub,
        targetUserId,
        clientId,
        role,
        action: 'assignRole',
      },
      t('client.logging.roleAssigned')
    );

    await this.userCache.invalidateUserDetail(clientId, targetUserId);
    await this.userCache.invalidateUserLists(clientId);

    return {
      success: true,
      data: null,
      message: t('client.success.roleAssigned', { role }),
    };
  }

  /**
   * Sets an employee's single role (admin, manager or staff) on this account and drops their
   * cached session data so the new permissions apply on their next request.
   */
  private async changeEmployeeRole(
    cxt: IRequestContext,
    user: IUserDocument,
    currentRoles: IUserRole[],
    role: IUserRoleType
  ): Promise<void> {
    const currentuser = cxt.currentuser!;
    const clientId = currentuser.client.cuid;
    const targetId = user._id.toString();

    if (currentRoles.includes(IUserRole.SUPER_ADMIN)) {
      throw new ForbiddenError({ message: t('client.errors.cannotChangeAccountOwnerRole') });
    }
    if (targetId === currentuser.sub) {
      throw new ForbiddenError({ message: t('client.errors.cannotChangeOwnRole') });
    }
    if (currentRoles.length === 1 && currentRoles[0] === role) return;

    if (currentRoles.includes(IUserRole.ADMIN) && role !== IUserRole.ADMIN) {
      const otherAdmins = await this.userDAO.list({
        _id: { $ne: user._id },
        cuids: {
          $elemMatch: {
            cuid: clientId,
            roles: { $in: [IUserRole.ADMIN, IUserRole.SUPER_ADMIN] },
            isConnected: true,
          },
        },
        deletedAt: null,
        isActive: true,
      });
      if (otherAdmins.items.length === 0) {
        throw new ForbiddenError({ message: t('client.errors.cannotDemoteLastAdmin') });
      }
    }

    await this.userDAO.updateById(
      targetId,
      { $set: { 'cuids.$[elem].roles': [role], 'cuids.$[elem].primaryRole': role } },
      { arrayFilters: [{ 'elem.cuid': clientId }] }
    );

    this.log.info(
      {
        adminId: currentuser.sub,
        targetUserId: user.uid,
        clientId,
        from: currentRoles,
        role,
        action: 'changeRole',
      },
      t('client.logging.roleAssigned')
    );

    await this.authCache.invalidateCurrentUser(targetId, clientId);
    await this.userCache.invalidateUserDetail(clientId, user.uid);
    await this.userCache.invalidateUserLists(clientId);
  }

  async removeUserRole(
    cxt: IRequestContext,
    targetUserId: string,
    role: IUserRoleType
  ): Promise<ISuccessReturnData> {
    const currentuser = cxt.currentuser!;
    const clientId = currentuser.client.cuid;

    const user = await this.userDAO.getUserByUId(targetUserId);
    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const clientConnection = user.cuids.find((c) => c.cuid === clientId);
    if (!clientConnection) {
      throw new NotFoundError({ message: t('client.errors.userNotInClient') });
    }

    if (!clientConnection.roles.includes(role as IUserRole)) {
      throw new NotFoundError({ message: t('client.errors.roleNotFound') });
    }

    if (clientConnection.roles.length <= 1) {
      throw new BadRequestError({
        message: t('client.errors.mustHaveAtLeastOneRole'),
      });
    }

    if (role === ROLES.ADMIN) {
      const adminUsers = await this.userDAO.list({
        cuids: {
          $elemMatch: {
            cuid: clientId,
            roles: ROLES.ADMIN,
            isConnected: true,
          },
        },
        deletedAt: null,
        isActive: true,
      });

      if (adminUsers.items.length <= 1) {
        throw new ForbiddenError({ message: t('client.errors.cannotRemoveLastAdmin') });
      }
    }

    await this.userDAO.updateById(
      user._id.toString(),
      {
        $pull: { 'cuids.$[elem].roles': role },
      },
      {
        arrayFilters: [{ 'elem.cuid': clientId }],
      }
    );

    this.log.info(
      {
        adminId: currentuser.sub,
        targetUserId,
        clientId,
        role,
        action: 'removeRole',
      },
      t('client.logging.roleRemoved')
    );

    await this.userCache.invalidateUserDetail(clientId, targetUserId);
    await this.userCache.invalidateUserLists(clientId);

    return {
      success: true,
      data: null,
      message: t('client.success.roleRemoved', { role }),
    };
  }

  async getUserRoles(
    cxt: IRequestContext,
    targetUserId: string
  ): Promise<ISuccessReturnData<{ roles: IUserRoleType[] }>> {
    const currentuser = cxt.currentuser!;
    const clientId = currentuser.client.cuid;

    const user = await this.userDAO.getUserByUId(targetUserId);
    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const clientConnection = user.cuids.find((c) => c.cuid === clientId);
    if (!clientConnection) {
      throw new NotFoundError({ message: t('client.errors.userNotInClient') });
    }

    return {
      success: true,
      data: { roles: clientConnection.roles },
      message: t('common.success.retrieved', { resource: 'User roles' }),
    };
  }

  async disconnectUser(cxt: IRequestContext, targetUserId: string): Promise<ISuccessReturnData> {
    const currentuser = cxt.currentuser!;
    const clientId = currentuser.client.cuid;

    const user = await this.userDAO.getUserByUId(targetUserId);
    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const clientConnection = user.cuids.find((c) => c.cuid === clientId);
    if (!clientConnection) {
      throw new NotFoundError({ message: t('client.errors.userNotInClient') });
    }

    if (!clientConnection.isConnected) {
      throw new BadRequestError({
        message: t('common.errors.alreadyInState', { resource: 'User', state: 'disconnected' }),
      });
    }

    if (clientConnection.roles.includes(IUserRole.ADMIN)) {
      const connectedAdmins = await this.userDAO.list({
        cuids: {
          $elemMatch: {
            cuid: clientId,
            roles: ROLES.ADMIN,
            isConnected: true,
          },
        },
        deletedAt: null,
        isActive: true,
      });

      if (connectedAdmins.items.length <= 1) {
        throw new ForbiddenError({ message: t('client.errors.cannotDisconnectLastAdmin') });
      }
    }

    await this.userDAO.updateById(
      user._id.toString(),
      {
        $set: { 'cuids.$[elem].isConnected': false },
      },
      {
        arrayFilters: [{ 'elem.cuid': clientId }],
      }
    );

    // Kill the user's session for this client immediately
    this.emitterService.emit(EventTypes.USER_DISCONNECTED, {
      disconnectedBy: currentuser.sub,
      userId: user._id.toString(),
      uid: user.uid,
      cuid: clientId,
    });

    // Emit event for subscription seat tracking (employee roles only)
    const EMPLOYEE_ROLES = ['super-admin', 'admin', 'manager', 'staff'];
    const isEmployee = clientConnection.roles.some((role) => EMPLOYEE_ROLES.includes(role));

    if (isEmployee) {
      this.emitterService.emit(EventTypes.USER_ARCHIVED, {
        userId: user._id.toString(),
        cuid: clientId,
        roles: clientConnection.roles,
        archivedBy: currentuser.uid,
        createdAt: new Date(),
      });

      this.log.info('USER_ARCHIVED event emitted for seat tracking', {
        userId: targetUserId,
        cuid: clientId,
        roles: clientConnection.roles,
      });
    }

    // Send disconnection notification to the affected user
    try {
      const client = await this.clientDAO.getClientByCuid(clientId);
      const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
      emailQueue.addToEmailQueue(JOB_NAME.ACCOUNT_DISCONNECTED_JOB, {
        to: user.email,
        requestId: cxt.requestId,
        subject: 'Your Account Connection Has Been Removed',
        emailType: MailType.ACCOUNT_DISCONNECTED,
        client: { cuid: clientId, id: client?._id.toString() || '' },
        data: {
          fullname: user.email,
          companyName:
            client?.displayName ||
            (client as any)?.companyProfile?.legalEntityName ||
            'your account',
          disconnectedAt: new Date().toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
          }),
          roles: clientConnection.roles.join(', '),
        },
      });
    } catch (emailError) {
      this.log.error('Failed to queue disconnection email', {
        targetUserId,
        error: emailError,
      });
    }

    this.log.info(
      {
        adminId: currentuser.sub,
        targetUserId,
        clientId,
        action: 'disconnectUser',
      },
      t('client.logging.userDisconnected')
    );

    await this.userCache.invalidateUserDetail(clientId, targetUserId);
    await this.userCache.invalidateUserLists(clientId);

    return {
      success: true,
      data: null,
      message: t('common.success.updated', { resource: 'User connection' }),
    };
  }

  async reconnectUser(cxt: IRequestContext, targetUserId: string): Promise<ISuccessReturnData> {
    const currentuser = cxt.currentuser!;
    const clientId = currentuser.client.cuid;

    const user = await this.userDAO.getUserByUId(targetUserId);
    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const clientConnection = user.cuids.find((c) => c.cuid === clientId);
    if (!clientConnection) {
      throw new NotFoundError({ message: t('client.errors.userNotInClient') });
    }

    if (clientConnection.isConnected) {
      throw new BadRequestError({
        message: t('common.errors.alreadyInState', { resource: 'User', state: 'connected' }),
      });
    }

    await this.userDAO.updateById(
      user._id.toString(),
      {
        $set: { 'cuids.$[elem].isConnected': true },
      },
      {
        arrayFilters: [{ 'elem.cuid': clientId }],
      }
    );

    // If this is a primary vendor, restore the Vendor document's connection status
    const isVendor = clientConnection?.roles?.includes(IUserRole.VENDOR as any);
    const isPrimaryVendor = isVendor && !clientConnection?.linkedVendorUid;

    if (isPrimaryVendor) {
      const vendor = await this.vendorDAO.getVendorByprimaryAccountHolderUserId(
        user._id.toString()
      );
      if (vendor) {
        await this.vendorDAO.reconnectClient(vendor._id.toString(), clientId);
      }
    }

    this.log.info(
      {
        adminId: currentuser.sub,
        targetUserId,
        clientId,
        action: 'reconnectUser',
      },
      t('client.logging.userReconnected')
    );

    await this.userCache.invalidateUserDetail(clientId, targetUserId);
    await this.userCache.invalidateUserLists(clientId);

    return {
      success: true,
      data: null,
      message: t('common.success.updated', { resource: 'User connection' }),
    };
  }

  /**
   * Assign a department to a user (employee roles only)
   * Departments provide fine-grained permission control within employee roles
   */
  async assignDepartment(
    cxt: IRequestContext,
    targetUserId: string,
    department: EmployeeDepartment
  ): Promise<ISuccessReturnData<{ department: EmployeeDepartment }>> {
    const currentuser = cxt.currentuser!;
    const clientId = currentuser.client.cuid;

    if (!Object.values(EmployeeDepartment).includes(department)) {
      throw new BadRequestError({ message: t('client.errors.invalidDepartment') });
    }

    // Get user and validate
    const user = await this.userDAO.getUserByUId(targetUserId);
    if (!user) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const clientConnection = user.cuids.find((c) => c.cuid === clientId);
    if (!clientConnection) {
      throw new NotFoundError({ message: t('client.errors.userNotInClient') });
    }

    // Validate user is an employee
    const roles = clientConnection.roles;
    if (!RoleHelpers.isEmployeeRole(roles[0])) {
      throw new BadRequestError({
        message: t('client.errors.departmentEmployeeOnly'),
      });
    }

    // Get profile
    const profile = await this.profileDAO.getProfileByUserId(user._id);
    if (!profile) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'User profile' }),
      });
    }

    // Initialize employeeInfo if null to avoid MongoDB PathNotViable error
    if (!profile.employeeInfo) {
      await this.profileDAO.updateById(profile._id.toString(), { $set: { employeeInfo: {} } });
    }
    await this.profileDAO.updateCommonEmployeeInfo(profile._id.toString(), {
      department: department,
    });
    await this.authCache.invalidateUserSession(user._id.toString(), clientId);
    await this.userCache.invalidateUserDetail(clientId, targetUserId);

    this.log.info(
      {
        adminId: currentuser.sub,
        targetUserId,
        clientId,
        department,
        action: 'assignDepartment',
      },
      'Department assigned to user'
    );

    return {
      success: true,
      data: { department },
      message: t('client.success.departmentAssigned', { department }),
    };
  }

  async verifyAccount(cxt: IRequestContext): Promise<ISuccessReturnData<{ isVerified: boolean }>> {
    const currentuser = cxt.currentuser!;
    const start = process.hrtime.bigint();
    const { cuid } = cxt.request.params;

    // Fetch client
    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      this.log.error(
        {
          cuid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        t('common.errors.notFound', { resource: 'Client' })
      );
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    // Check if already verified
    if (client.isVerified) {
      this.log.warn(
        {
          cuid,
          userId: currentuser.sub,
          requestId: cxt.requestId,
        },
        'Account is already verified'
      );
      throw new BadRequestError({
        message: t('common.errors.alreadyInState', { resource: 'Account', state: 'verified' }),
      });
    }

    // Update client to verified status
    const updatedClient = await this.clientDAO.updateById(client._id.toString(), {
      $set: {
        isVerified: true,
        // Verified by hand, so an earlier Stripe session's status and error no longer apply
        'identityVerification.sessionStatus': 'admin_verified',
        'identityVerification.lastError': null,
        'identityVerification.verifiedAt': new Date(),
        'identityVerification.verifiedBy': currentuser.sub,
      },
    });

    if (!updatedClient) {
      this.log.error(
        {
          cuid,
          url: cxt.request.url,
          userId: currentuser?.sub,
          requestId: cxt.requestId,
          duration: getRequestDuration(start).durationInMs,
        },
        'Failed to update client verification status'
      );
      throw new BadRequestError({ message: t('client.errors.verificationFailed') });
    }

    await this.announceVerificationStatus(cuid, client.accountAdmin?.toString(), 'verified');

    this.log.info(
      {
        cuid,
        userId: currentuser.sub,
        requestId: cxt.requestId,
        duration: getRequestDuration(start).durationInMs,
      },
      'Account verified successfully'
    );

    return {
      success: true,
      data: { isVerified: true },
      message: t('common.success.updated', { resource: 'Account verification' }),
    };
  }

  async initiateIdentityVerification(
    cxt: IRequestContext
  ): Promise<ISuccessReturnData<IIdentitySessionResponse>> {
    const currentuser = cxt.currentuser!;
    const { cuid } = cxt.request.params;

    if (currentuser.client.role !== ROLES.SUPER_ADMIN) {
      throw new ForbiddenError({ message: t('auth.errors.superAdminRequired') });
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client)
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    if (client.isVerified)
      throw new BadRequestError({ message: t('client.errors.alreadyVerified') });
    // Paystack accounts are verified by adding their payout bank account, not an ID check
    const provider = await this.paymentGatewayService.getProviderForClient(cuid, { client });
    if (provider === IPaymentGatewayProvider.PAYSTACK) {
      throw new BadRequestError({ message: t('client.errors.verifyWithBankAccount') });
    }

    const returnUrl = `${envVariables.FRONTEND.URL}/client/${cuid}/account_settings`;

    const { data, success } = await this.paymentGatewayService.createIdentityVerificationSession(
      IPaymentGatewayProvider.STRIPE,
      {
        email: currentuser.email,
        metadata: { cuid, userId: currentuser.sub },
        returnUrl,
      }
    );

    if (!success || !data) {
      throw new BadRequestError({ message: t('client.errors.identitySessionFailed') });
    }

    await this.clientDAO.updateById(client._id.toString(), {
      $set: {
        'identityVerification.sessionId': data.sessionId,
        // Nothing submitted yet: Stripe calls this requires_input, but it isn't a failed check
        'identityVerification.sessionStatus': 'created',
        'identityVerification.lastError': null,
      },
    });

    this.log.info({ cuid, sessionId: data.sessionId }, 'Identity verification session created');
    return { success: true, data };
  }

  /**
   * Stripe Identity webhooks. processing: the document was submitted and is being checked (the
   * async test flow takes minutes) · requires_input: the check failed, lastError says why ·
   * canceled: the session was abandoned · verified: the account is verified.
   */
  async handleIdentityWebhookEvent(
    status: 'verified' | 'processing' | 'requires_input' | 'canceled',
    sessionId: string,
    lastError?: string | null
  ): Promise<void> {
    const client = await this.clientDAO.findFirst({
      'identityVerification.sessionId': sessionId,
    });
    if (!client) {
      this.log.warn({ sessionId }, 'No client found for identity webhook session');
      return;
    }
    // Stripe can deliver events out of order: a late processing event mustn't undo verification
    if (client.isVerified) {
      this.log.info({ cuid: client.cuid, status }, 'Identity webhook after verification — ignored');
      return;
    }

    if (status === 'verified') {
      const { data: report } = await this.paymentGatewayService.retrieveIdentityVerificationSession(
        IPaymentGatewayProvider.STRIPE,
        sessionId
      );

      await this.clientDAO.updateById(client._id.toString(), {
        $set: {
          isVerified: true,
          'identityVerification.sessionStatus': 'stripe_verified',
          'identityVerification.lastError': null,
          'identityVerification.documentType': report?.documentType,
          'identityVerification.issuingCountry': report?.issuingCountry,
          'identityVerification.verifiedAt': new Date(),
        },
      });
    } else {
      await this.clientDAO.updateById(client._id.toString(), {
        $set: {
          'identityVerification.sessionStatus': status,
          'identityVerification.lastError':
            status === 'requires_input' ? (lastError ?? null) : null,
        },
      });
    }

    await this.announceVerificationStatus(client.cuid, client.accountAdmin?.toString(), status);
  }

  /**
   * Tells the account's team that verification changed: busts their cached current user (it
   * carries client.isVerified) and sends a refetch signal, so the banner and the verification
   * card update without a reload. The account owner also gets a bell notification when the
   * check finishes. Side effects only — failures are logged, never thrown, so a notification
   * problem doesn't fail the Stripe webhook and trigger a duplicate retry.
   */
  private async announceVerificationStatus(
    cuid: string,
    adminId: string | undefined,
    status: 'verified' | 'processing' | 'requires_input' | 'canceled'
  ): Promise<void> {
    try {
      const { items: team } = await this.userDAO.list(
        {
          cuids: {
            $elemMatch: {
              cuid,
              isConnected: true,
              roles: { $in: [...ROLE_GROUPS.EMPLOYEE_ROLES] },
            },
          },
          deletedAt: null,
        },
        { projection: '_id', limit: 1000 }
      );
      const teamIds = (team ?? []).map((member) => member._id.toString());
      await Promise.allSettled(
        teamIds.map(async (userId) => {
          await this.authCache.invalidateCurrentUser(userId, cuid);
          await this.sseService.sendToUser(
            userId,
            cuid,
            { resource: 'identity', action: status },
            'resource-event'
          );
        })
      );

      const finished = status === 'verified' || status === 'requires_input';
      if (!finished) return;
      if (!adminId) {
        this.log.warn({ cuid, status }, 'No account admin found for identity verification update');
        return;
      }
      const isVerified = status === 'verified';
      await this.notificationService.createNotification(cuid, NotificationTypeEnum.SYSTEM, {
        type: NotificationTypeEnum.SYSTEM,
        recipientType: RecipientTypeEnum.INDIVIDUAL,
        recipient: adminId,
        priority: NotificationPriorityEnum.HIGH,
        title: t(isVerified ? 'client.identity.verifiedTitle' : 'client.identity.failedTitle'),
        message: t(
          isVerified ? 'client.identity.verifiedMessage' : 'client.identity.failedMessage'
        ),
        actionUrl: `/client/${cuid}/account_settings`,
        cuid,
        metadata: {},
      });
    } catch (error) {
      this.log.error({ error, cuid, status }, 'Failed to announce identity verification status');
    }
  }

  registerEventListeners(): void {
    this.emitterService.on(
      EventTypes.PAYMENT_PROCESSOR_VERIFIED,
      this.handlePaymentProcessorVerified.bind(this)
    );
    this.emitterService.on(
      EventTypes.PAYMENT_DISPUTE_CREATED,
      this.handleDisputeCreated.bind(this)
    );
    this.emitterService.on(EventTypes.PAYMENT_DISPUTE_WON, this.handleDisputeWon.bind(this));
    this.emitterService.on(EventTypes.PAYMENT_DISPUTE_LOST, this.handleDisputeLost.bind(this));
    this.emitterService.on(
      EventTypes.PAYMENT_DISPUTE_REVERSAL_FAILED,
      this.handleDisputeReversalFailed.bind(this)
    );
  }

  private async handlePaymentProcessorVerified({
    cuid,
    accountId,
    ownerType,
    vuid,
  }: PaymentProcessorVerifiedPayload): Promise<void> {
    try {
      // Vendor payout account verified — notify the vendor's primary account holder for this client
      if (ownerType === 'vendor' && vuid) {
        const vendor = await this.vendorDAO.findFirst({ vuid, deletedAt: null });
        const clientConn = vendor?.connectedClients?.find((c: any) => c.cuid === cuid);
        const recipientId = clientConn?.primaryAccountHolderUserId?.toString();

        if (!recipientId) {
          this.log.warn(
            { cuid, vuid },
            'No vendor primary account holder found for payout verification'
          );
          return;
        }

        // Sync payout flags to vendor's per-client record so payVendor() passes
        await this.vendorDAO.updateClientPayoutAccount(vuid, cuid, {
          isSetup: true,
          payoutsEnabled: true,
          chargesEnabled: true,
        });

        await this.authCache.invalidateCurrentUser(recipientId, cuid);

        await this.sseService.sendToUser(
          recipientId,
          cuid,
          {
            resource: 'payout',
            action: 'verified',
            message: 'Your payout account has been verified and is ready to receive payments.',
            timestamp: new Date().toISOString(),
          },
          'resource-event'
        );

        await this.notificationService.createNotification(cuid, NotificationTypeEnum.PAYMENT, {
          type: NotificationTypeEnum.PAYMENT,
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient: recipientId,
          priority: NotificationPriorityEnum.HIGH,
          title: 'Payout Account Verified',
          message:
            'Your payout account has been verified. You can now receive rent payments directly to your bank account.',
          cuid,
          metadata: {},
        });

        this.log.info(
          { cuid, vuid, recipientId, accountId },
          'Payout account verified — vendor notified'
        );
        return;
      }

      // PM payout account verified — notify the PM account admin
      const client = await this.clientDAO.findFirst({ cuid });
      const adminId = client?.accountAdmin?.toString();
      if (!adminId) {
        this.log.warn({ cuid }, 'No account admin found for payout verification notification');
        return;
      }

      await this.authCache.invalidateCurrentUser(adminId, cuid);

      await this.sseService.sendToUser(
        adminId,
        cuid,
        {
          resource: 'payout',
          action: 'verified',
          message: 'Your payout account has been verified and is ready to receive payments.',
          timestamp: new Date().toISOString(),
        },
        'resource-event'
      );

      await this.notificationService.createNotification(cuid, NotificationTypeEnum.PAYMENT, {
        type: NotificationTypeEnum.PAYMENT,
        recipientType: RecipientTypeEnum.INDIVIDUAL,
        recipient: adminId,
        priority: NotificationPriorityEnum.HIGH,
        title: 'Payout Account Verified',
        message:
          'Your payout account has been verified. You can now receive rent payments directly to your bank account.',
        cuid,
        metadata: {},
      });

      this.log.info({ cuid, adminId, accountId }, 'Payout account verified — PM notified');
    } catch (error) {
      this.log.error({ error, cuid }, 'Failed to handle payment processor verified event');
    }
  }

  private async handleDisputeCreated({
    cuid,
    amount,
    currency,
    reason,
    disputeId,
    invoiceNumber,
    chargeId,
  }: PaymentDisputeCreatedPayload): Promise<void> {
    try {
      const amountFormatted = `${FinancialCalculator.centsToDisplay(amount)} ${currency.toUpperCase()}`;
      await this.notificationService.createNotification(cuid, NotificationTypeEnum.PAYMENT, {
        type: NotificationTypeEnum.PAYMENT,
        recipientType: RecipientTypeEnum.ANNOUNCEMENT,
        required: true,
        priority: NotificationPriorityEnum.HIGH,
        title: 'Payment Dispute Opened',
        message: `A dispute of ${amountFormatted} was filed for invoice ${invoiceNumber}. The transfer has been reversed pending resolution.`,
        cuid,
        targetRoles: [ROLES.SUPER_ADMIN],
        metadata: { disputeId, chargeId, invoiceNumber, amount, currency, reason },
      });
    } catch (error) {
      this.log.error({ error, cuid }, 'Failed to handle dispute created event');
    }
  }

  private async handleDisputeWon({
    cuid,
    amount,
    currency,
    disputeId,
    invoiceNumber,
    chargeId,
  }: PaymentDisputeWonPayload): Promise<void> {
    try {
      const amountFormatted = `${FinancialCalculator.centsToDisplay(amount)} ${currency.toUpperCase()}`;
      await this.notificationService.createNotification(cuid, NotificationTypeEnum.PAYMENT, {
        type: NotificationTypeEnum.PAYMENT,
        recipientType: RecipientTypeEnum.ANNOUNCEMENT,
        priority: NotificationPriorityEnum.MEDIUM,
        title: 'Dispute Resolved — Funds Returned',
        message: `The dispute for invoice ${invoiceNumber} was resolved in your favor. ${amountFormatted} has been re-transferred to your account.`,
        cuid,
        targetRoles: [ROLES.SUPER_ADMIN],
        metadata: { disputeId, chargeId, invoiceNumber, amount, currency },
      });
    } catch (error) {
      this.log.error({ error, cuid }, 'Failed to handle dispute won event');
    }
  }

  private async handleDisputeLost({
    cuid,
    amount,
    currency,
    disputeId,
    invoiceNumber,
    chargeId,
  }: PaymentDisputeLostPayload): Promise<void> {
    try {
      const amountFormatted = `${FinancialCalculator.centsToDisplay(amount)} ${currency.toUpperCase()}`;
      await this.notificationService.createNotification(cuid, NotificationTypeEnum.PAYMENT, {
        type: NotificationTypeEnum.PAYMENT,
        recipientType: RecipientTypeEnum.ANNOUNCEMENT,
        required: true,
        priority: NotificationPriorityEnum.HIGH,
        title: 'Dispute Lost — Payouts Blocked',
        message: `The dispute for invoice ${invoiceNumber} was lost. ${amountFormatted} has been debited from the platform account. Payouts have been blocked pending review.`,
        cuid,
        targetRoles: [ROLES.SUPER_ADMIN],
        metadata: { disputeId, chargeId, invoiceNumber, amount, currency },
      });
    } catch (error) {
      this.log.error({ error, cuid }, 'Failed to handle dispute lost event');
    }
  }

  async updateTenantFeatures(
    cxt: IRequestContext,
    features: Partial<ITenantFeatureSettings>
  ): Promise<ISuccessReturnData<IClientDocument>> {
    const { cuid } = cxt.request.params;

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    if (features.smsNotifications === true && !this.featureFlagService.isEnabled(FeatureFlag.SMS)) {
      throw new ForbiddenError({ message: t('common.errors.featureNotAvailable') });
    }

    const allowedKeys: (keyof ITenantFeatureSettings)[] = [
      'tenantPortalActive',
      'maintenanceRequests',
      'onlinePayments',
      'smsNotifications',
      'inspections',
      'guestPass',
    ];

    const updateSet: Record<string, boolean> = {};
    for (const key of allowedKeys) {
      if (key in features && typeof features[key] === 'boolean') {
        updateSet[`settings.tenantFeatures.${key}`] = features[key] as boolean;
      }
    }

    if (Object.keys(updateSet).length === 0) {
      throw new BadRequestError({ message: t('client.errors.noTenantFeaturesProvided') });
    }

    const updated = await this.clientDAO.updateById(client._id.toString(), { $set: updateSet });
    if (!updated) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    // Bust cached sessions for every portal user (tenants and unit owners) so the updated
    // tenantFeatures take effect immediately
    const [tenants, owners] = await Promise.all([
      this.userDAO.getUsersByClientIdAndRole(cuid, ROLES.TENANT),
      this.userDAO.getUsersByClientIdAndRole(cuid, ROLES.OWNER),
    ]);
    const tenantUsers = [...(tenants?.items ?? []), ...(owners?.items ?? [])];
    await Promise.allSettled(
      tenantUsers.map(async (tenant: any) => {
        const userId = tenant._id.toString();
        await this.authCache.invalidateCurrentUser(userId, cuid);
        await this.sseService.sendToUser(
          userId,
          cuid,
          {
            resource: 'clientSettings',
            action: 'tenant-features-updated',
            message: 'Your available features have been updated.',
            timestamp: new Date().toISOString(),
          },
          'resource-event'
        );
      })
    );

    return { success: true, data: updated };
  }

  private async handleDisputeReversalFailed({
    cuid,
    disputeId,
    transferId,
    amount,
    currency,
  }: PaymentDisputeReversalFailedPayload): Promise<void> {
    try {
      const amountFormatted = `${FinancialCalculator.centsToDisplay(amount)} ${currency.toUpperCase()}`;
      await this.notificationService.createNotification(cuid, NotificationTypeEnum.PAYMENT, {
        type: NotificationTypeEnum.PAYMENT,
        recipientType: RecipientTypeEnum.ANNOUNCEMENT,
        required: true,
        priority: NotificationPriorityEnum.HIGH,
        title: 'Dispute Transfer Reversal Failed — Payouts Blocked',
        message: `The transfer reversal for dispute ${disputeId} failed (${amountFormatted}). Payouts have been blocked automatically. Manual review required.`,
        cuid,
        targetRoles: [ROLES.SUPER_ADMIN],
        metadata: { disputeId, transferId, amount, currency },
      });
    } catch (error) {
      this.log.error({ error, cuid }, 'Failed to handle dispute reversal failed event');
    }
  }
}
