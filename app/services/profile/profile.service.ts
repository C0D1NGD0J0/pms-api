import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { AuthCache } from '@caching/auth.cache';
import { UserCache } from '@caching/user.cache';
import { S3Service } from '@services/fileUpload/awsS3';
import { IUserRoleType } from '@shared/constants/roles.constants';
import { ROLE_GROUPS, ROLES } from '@shared/constants/roles.constants';
import { NotificationCategory } from '@interfaces/notification.interface';
import { ProfileValidations } from '@shared/validations/ProfileValidation';
import { MediaUploadService } from '@services/mediaUpload/mediaUpload.service';
import { EventEmitterService, VendorService, UserService } from '@services/index';
import { BadRequestError, ForbiddenError, NotFoundError } from '@shared/customErrors';
import { computeProfileCompletion, buildDotNotation, createLogger } from '@utils/index';
import {
  PaymentProcessorDAO,
  SubscriptionDAO,
  ProfileDAO,
  ClientDAO,
  VendorDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  sanitizeNotificationUpdate,
  getCategoriesForRole,
} from '@services/notification/notificationPolicy';
import {
  ExtractedMediaFile,
  IProfileUpdateData,
  ISuccessReturnData,
  IProfileCompletion,
  IProfileDocument,
  IProfileEditData,
  IRequestContext,
  UploadResult,
  ICurrentUser,
  EventTypes,
  TenantInfo,
} from '@interfaces/index';

interface IConstructor {
  paymentProcessorDAO: PaymentProcessorDAO;
  mediaUploadService: MediaUploadService;
  emitterService: EventEmitterService;
  subscriptionDAO: SubscriptionDAO;
  vendorService: VendorService;
  userService: UserService;
  profileDAO: ProfileDAO;
  s3Service: S3Service;
  vendorDAO: VendorDAO;
  authCache: AuthCache;
  userCache: UserCache;
  clientDAO: ClientDAO;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

export class ProfileService {
  private readonly profileDAO: ProfileDAO;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly vendorDAO: VendorDAO;
  private readonly clientDAO: ClientDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly userDAO: UserDAO;
  private readonly vendorService: VendorService;
  private readonly userService: UserService;
  private readonly emitterService: EventEmitterService;
  private readonly mediaUploadService: MediaUploadService;
  private readonly authCache: AuthCache;
  private readonly userCache: UserCache;
  private readonly logger: Logger;
  private readonly s3Service: S3Service;

  constructor({
    s3Service,
    profileDAO,
    paymentProcessorDAO,
    subscriptionDAO,
    clientDAO,
    vendorDAO,
    leaseDAO,
    userDAO,
    vendorService,
    userService,
    emitterService,
    mediaUploadService,
    authCache,
    userCache,
  }: IConstructor) {
    this.s3Service = s3Service;
    this.userDAO = userDAO;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.subscriptionDAO = subscriptionDAO;
    this.vendorDAO = vendorDAO;
    this.leaseDAO = leaseDAO;
    this.clientDAO = clientDAO;
    this.authCache = authCache;
    this.userCache = userCache;
    this.profileDAO = profileDAO;
    this.userService = userService;
    this.vendorService = vendorService;
    this.emitterService = emitterService;
    this.mediaUploadService = mediaUploadService;
    this.logger = createLogger('ProfileService');
  }

  async completeTour(userId: string, tourId: string): Promise<void> {
    await this.profileDAO.addCompletedTour(userId, tourId);
  }

  async resetTours(userId: string): Promise<void> {
    await this.profileDAO.removeAllCompletedTours(userId);
  }

  async updateEmployeeInfo(
    profileId: string,
    cuid: string,
    employeeInfo: any,
    userRole: IUserRoleType,
    actorRole?: string
  ): Promise<ISuccessReturnData<IProfileDocument>> {
    try {
      const validation = ProfileValidations.updateEmployeeInfo.safeParse(employeeInfo);
      if (!validation.success) {
        throw new BadRequestError({
          message: `Validation failed: ${validation.error.issues.map((i) => i.message).join(', ')}`,
        });
      }

      if (!ROLE_GROUPS.EMPLOYEE_ROLES.includes(userRole as any)) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions'),
        });
      }

      const profile = await this.profileDAO.findFirst({ _id: new Types.ObjectId(profileId) });
      if (!profile) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      await this.ensureClientRoleInfo(profile.user.toString(), cuid);

      // department sets a staff member's permission grants, so it only changes through the
      // admin-only assignDepartment endpoint (which also refreshes their session) — a profile
      // save, including someone editing their own profile, must not change it or permissions.
      const {
        reportsTo: supervisorUid,
        department: _department,
        permissions: _permissions,
        employeeId,
        startDate,
        ...employeeFields
      } = validation.data;
      // Employee ID and start date are HR records only the account owner sets
      const canSetHrFields = actorRole === ROLES.SUPER_ADMIN || actorRole === ROLES.ROOT_ADMIN;
      if (canSetHrFields) {
        Object.assign(employeeFields, {
          ...(employeeId !== undefined && { employeeId }),
          ...(startDate !== undefined && { startDate }),
        });
      }
      const employeeUpdate = supervisorUid
        ? {
            ...employeeFields,
            reportsTo: await this.userService.resolveSupervisorId(
              cuid,
              supervisorUid,
              profile.user.toString()
            ),
          }
        : employeeFields;

      const result = await this.profileDAO.updateEmployeeInfo(profileId, cuid, employeeUpdate);

      if (!result) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      this.logger.info(`Employee info updated for profile ${profileId}, client ${cuid}`);

      return {
        success: true,
        data: result,
        message: t('profile.success.employeeInfoUpdated'),
      };
    } catch (error) {
      this.logger.error(`Error updating employee info for profile ${profileId}:`, error);
      throw error;
    }
  }

  async updateVendorInfo(
    profileId: string,
    cuid: string,
    vendorInfo: any,
    userRole: IUserRoleType,
    callerUserId: string
  ): Promise<ISuccessReturnData<IProfileDocument>> {
    try {
      if (userRole !== ROLES.VENDOR) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions'),
        });
      }

      const profile = await this.profileDAO.findFirst({ _id: new Types.ObjectId(profileId) });
      if (!profile) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      // Get the vendor entity for this user
      const vendor = await this.vendorService.getVendorByUserId(profile.user.toString());
      if (!vendor) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Vendor entity' }),
        });
      }

      // The vendor link fields are system-managed (set at invitation acceptance), never client-edited
      const {
        vendorId: _vendorId,
        linkedVendorUid: _linkedVendorUid,
        isLinkedAccount: _isLinkedAccount,
        ...businessInfo
      } = vendorInfo ?? {};

      // Update the vendor entity with new information — ownership enforced in vendorService,
      // which resolves the vendor by vuid
      await this.vendorService.updateVendorInfo(vendor.vuid, businessInfo, undefined, callerUserId);

      // Update profile vendorInfo to maintain reference (if needed)
      await this.ensureClientRoleInfo(profile.user.toString(), cuid);

      // Get the updated profile to return current data
      const updatedProfile = await this.profileDAO.findFirst({
        _id: new Types.ObjectId(profileId),
      });
      if (!updatedProfile) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      this.logger.info(`Vendor info updated for profile ${profileId}, client ${cuid}`);

      return {
        success: true,
        data: updatedProfile,
        message: t('profile.success.vendorInfoUpdated'),
      };
    } catch (error) {
      this.logger.error(`Error updating vendor info for profile ${profileId}:`, error);
      throw error;
    }
  }

  async updateTenantInfo(
    cuid: string,
    profileId: string,
    tenantInfo: Partial<TenantInfo>
  ): Promise<ISuccessReturnData<IProfileDocument>> {
    try {
      const validation = ProfileValidations.updateTenantInfo.safeParse(tenantInfo);
      if (!validation.success) {
        throw new BadRequestError({
          message: `Validation failed: ${validation.error.issues.map((i) => i.message).join(', ')}`,
        });
      }
      const profile = await this.profileDAO.findFirst({ _id: new Types.ObjectId(profileId) });
      if (!profile) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }
      await this.ensureClientRoleInfo(profile.user.toString(), cuid);

      const tenantUpdateData = buildDotNotation({ tenantInfo: validation.data });
      const result = await this.profileDAO.updateById(profileId, { $set: tenantUpdateData });

      if (!result) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      this.logger.info(`Tenant info updated for profile ${profileId}, client ${cuid}`);

      return {
        success: true,
        data: result,
        message: t('profile.success.tenantInfoUpdated'),
      };
    } catch (error) {
      this.logger.error(`Error updating tenant info for profile ${profileId}:`, error);
      throw error;
    }
  }

  private async ensureClientRoleInfo(
    userId: string,
    cuid: string,
    role?: string,
    linkedVendorUid?: string
  ): Promise<void> {
    try {
      if (!userId || !cuid) {
        throw new BadRequestError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      const [clientInfo, userInfo] = await Promise.all([
        this.clientDAO.getClientByCuid(cuid),
        this.userDAO.getUserById(userId),
      ]);

      if (!userInfo || !clientInfo) {
        throw new NotFoundError({
          message: t('user.errors.notFound'),
        });
      }

      const hasClientConnection = userInfo.cuids.some((c) => c.cuid === cuid);

      if (!hasClientConnection) {
        await this.userDAO.updateById(userId, {
          $push: {
            cuids: {
              cuid,
              roles: [role || (ROLES.VENDOR as IUserRoleType)],
              isConnected: true,
              displayName: clientInfo.displayName,
              linkedVendorUid: role === ROLES.VENDOR ? linkedVendorUid : null,
            },
          },
        });
      }
    } catch (error) {
      this.logger.error(`Error ensuring client role info: ${error.message}`);
      throw error;
    }
  }

  private async validateAndPrepareContext(
    userId: string,
    cuid: string,
    role: IUserRoleType,
    linkedVendorUid?: string
  ): Promise<{ userId: string; cuid: string; role: IUserRoleType; linkedVendorUid?: string }> {
    await this.ensureClientRoleInfo(userId, cuid, role, linkedVendorUid);
    return { userId, cuid, role, linkedVendorUid };
  }

  private async fetchUserProfile(context: { userId: string }): Promise<IProfileDocument> {
    const profile = await this.profileDAO.findFirst({ user: new Types.ObjectId(context.userId) });
    if (!profile) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Profile' }),
      });
    }
    return profile;
  }

  private async handleVendorRoleIfNeeded(
    context: { userId: string; cuid: string; role: IUserRoleType; linkedVendorUid?: string },
    profile: IProfileDocument,
    metadata?: {
      vendorEntityData?: any;
      isPrimaryVendor?: boolean;
      isVendorTeamMember?: boolean;
    }
  ): Promise<{ profile: IProfileDocument; createdVendor?: any }> {
    if (context.role !== ROLES.VENDOR) {
      return { profile };
    }

    // Handle primary vendor creation
    if (metadata?.isPrimaryVendor && metadata?.vendorEntityData) {
      return await this.createPrimaryVendor(context, profile, metadata.vendorEntityData);
    }

    // Handle vendor team member linking
    if (metadata?.isVendorTeamMember) {
      return await this.linkVendorTeamMember(context, profile);
    }

    return { profile };
  }

  private async createPrimaryVendor(
    context: { userId: string; cuid: string; linkedVendorUid?: string },
    profile: IProfileDocument,
    vendorEntityData: any
  ): Promise<{ profile: IProfileDocument; createdVendor?: any }> {
    try {
      const vendorData = {
        isprimaryAccountHolderUserId: true,
        connectedClients: [
          {
            cuid: context.cuid,
            isConnected: true,
            primaryAccountHolderUserId: new Types.ObjectId(context.userId),
          },
        ],
        ...vendorEntityData,
      };

      const vendorResult = await this.vendorService.createVendor(
        vendorData,
        undefined,
        context.linkedVendorUid
      );
      const createdVendor = vendorResult.data;

      // Update profile with vendor reference
      if (createdVendor) {
        const updatedProfile = await this.profileDAO.updateVendorReference(profile.id, {
          vendorId: createdVendor._id.toString(),
          isLinkedAccount: false,
        });

        this.logger.info(`Created vendor entity ${createdVendor.vuid} for profile ${profile.id}`);
        return { profile: updatedProfile || profile, createdVendor };
      }

      return { profile, createdVendor };
    } catch (error) {
      this.logger.error(`Error creating vendor entity for profile ${profile.id}:`, error);
      // Continue with original profile if vendor creation fails
      return { profile };
    }
  }

  /**
   * Link vendor team member to existing vendor
   */
  private async linkVendorTeamMember(
    context: { linkedVendorUid?: string },
    profile: IProfileDocument
  ): Promise<{ profile: IProfileDocument }> {
    // vendorId is what the current-user payload keys vendorInfo (and its vuid) on
    const vendor = context.linkedVendorUid
      ? await this.vendorService.getVendorByVuid(context.linkedVendorUid)
      : null;
    const updatedProfile = await this.profileDAO.updateVendorReference(profile.id, {
      linkedVendorUid: context.linkedVendorUid,
      isLinkedAccount: true,
      ...(vendor && { vendorId: vendor._id.toString() }),
    });

    this.logger.info(
      `Linked vendor team member profile ${profile.id} to vendor ${context.linkedVendorUid}`
    );

    return { profile: updatedProfile || profile };
  }

  private async handleEmployeeRoleIfNeeded(
    context: { role: IUserRoleType; cuid: string },
    profile: IProfileDocument,
    metadata?: { employeeInfo?: any }
  ): Promise<IProfileDocument> {
    const employeeRoles = ROLE_GROUPS.EMPLOYEE_ROLES;

    if (!employeeRoles.includes(context.role as any)) {
      return profile;
    }

    const employeeData = await this.withInvitedSupervisorId(
      context.cuid,
      metadata?.employeeInfo || {}
    );
    const updatedProfile = await this.profileDAO.updateEmployeeInfo(
      profile.id,
      context.cuid,
      employeeData
    );

    this.logger.info(`Initialized employee info for profile ${profile.id} with metadata`);

    return updatedProfile || profile;
  }

  /**
   * Invitations name the supervisor by uid (older ones by ObjectId); the profile stores
   * their ObjectId. A supervisor who has since left the client is dropped rather than
   * failing the acceptance.
   */
  private async withInvitedSupervisorId(
    cuid: string,
    employeeInfo: Record<string, any>
  ): Promise<Record<string, any>> {
    const { reportsTo, ...employeeFields } = employeeInfo;
    if (!reportsTo) return employeeFields;

    const supervisor = await this.userService.findSupervisor(reportsTo, cuid);
    if (!supervisor) {
      this.logger.warn(`Invited supervisor ${String(reportsTo)} is not in client ${cuid}; skipped`);
      return employeeFields;
    }
    return { ...employeeFields, reportsTo: supervisor._id };
  }

  private buildSuccessResponse(
    profile: IProfileDocument,
    createdVendor?: any
  ): ISuccessReturnData<IProfileDocument> {
    if (!profile) {
      throw new NotFoundError({
        message: 'Error initializing user role.',
      });
    }

    return {
      success: true,
      data: profile,
      message: t('profile.success.roleInitialized'),
      ...(createdVendor && { vendorEntity: createdVendor }),
    };
  }

  async initializeRoleInfo(
    userId: string,
    cuid: string,
    role: IUserRoleType,
    linkedVendorUid?: string,
    metadata?: {
      employeeInfo?: any;
      vendorInfo?: any;
      vendorEntityData?: any;
      isPrimaryVendor?: boolean;
      isVendorTeamMember?: boolean;
    }
  ): Promise<ISuccessReturnData<IProfileDocument>> {
    const context = await this.validateAndPrepareContext(userId, cuid, role, linkedVendorUid);
    const profile = await this.fetchUserProfile(context);
    const vendorResult = await this.handleVendorRoleIfNeeded(context, profile, metadata);
    const finalProfile = await this.handleEmployeeRoleIfNeeded(
      context,
      vendorResult.profile,
      metadata
    );

    return this.buildSuccessResponse(finalProfile, vendorResult.createdVendor);
  }

  async getUserProfileForEdit(
    context: IRequestContext,
    uid: string | undefined
  ): Promise<ISuccessReturnData<IProfileEditData>> {
    const currentUser = context.currentuser!;
    const cuid = context.request.params.cuid;
    const targetUid = uid || currentUser.uid;

    try {
      if (
        targetUid !== currentUser.uid &&
        !(
          currentUser.client.cuid === cuid &&
          ROLE_GROUPS.MANAGEMENT_ROLES.includes(currentUser.client.role as any)
        )
      ) {
        throw new ForbiddenError({
          message: t('common.errors.insufficientPermissions'),
        });
      }

      const userDoc = await this.userService.getClientUserInfo(cuid, targetUid, currentUser);
      if (!userDoc.success || !userDoc.data) {
        throw new NotFoundError({
          message: t('user.errors.notFound'),
        });
      }

      const profileDoc = await this.profileDAO.getProfileByUserId(userDoc.data.profile.id);
      if (!profileDoc) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      const profileData: IProfileEditData = {
        personalInfo: {
          ...profileDoc.personalInfo,
          uid: targetUid,
          email: userDoc.data.profile.email,
          pendingEmail: userDoc.data.profile.pendingEmail ?? null,
          isActive: true,
        },
        settings: {
          ...profileDoc.settings,
          timeZone: profileDoc.settings.timeZone || 'UTC',
          lang: profileDoc.settings.lang || 'en',
        },
        userType: userDoc.data.profile.userType as
          | 'employee'
          | 'vendor'
          | 'tenant'
          | 'primary_account_holder',
        roles: userDoc.data.profile.roles as IUserRoleType[],
        policies: profileDoc.policies,
      };
      await this.signAvatar(profileData.personalInfo?.avatar);

      return {
        success: true,
        data: profileData,
        message: t('common.success.retrieved', { resource: 'Profile' }),
      };
    } catch (error) {
      this.logger.error(`Error getting user profile for edit (uid: ${targetUid}):`, error);
      throw error;
    }
  }

  private async validateAndGetProfileContext(
    cuid: string,
    uid: string,
    currentuser: ICurrentUser
  ): Promise<{
    profileId: string;
    userRole: IUserRoleType;
    userId: string;
  }> {
    if (
      currentuser.uid !== uid &&
      !(
        currentuser.client.cuid === cuid &&
        ROLE_GROUPS.MANAGEMENT_ROLES.includes(currentuser.client.role as any)
      )
    ) {
      throw new ForbiddenError({
        message: t('common.errors.insufficientPermissions'),
      });
    }

    const userData = await this.userService.getClientUserInfo(cuid, uid, currentuser);
    if (!userData.success || !userData.data) {
      throw new NotFoundError({
        message: t('user.errors.notFound'),
      });
    }

    const userDoc = await this.userDAO.findFirst({ uid });
    const profileDoc = await this.profileDAO.getProfileByUserId(userDoc?._id.toString() || '');
    if (!profileDoc) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Profile' }),
      });
    }

    return {
      profileId: profileDoc._id.toString(),
      userRole: userData.data.profile.roles?.[0] as IUserRoleType,
      userId: profileDoc.user.toString(),
    };
  }

  /**
   * Process and validate profile data updates
   */
  /**
   * Users own their notification preferences: an admin editing someone else's
   * profile can't change them. Categories the user's role/department isn't offered
   * are dropped, and email + in-app can't both be switched off.
   */
  private async cleanNotificationUpdate(
    notifications: Record<string, unknown>,
    profileId: string,
    userId: string,
    userRole: IUserRoleType,
    currentuser: ICurrentUser
  ): Promise<Record<string, unknown> | undefined> {
    if (currentuser.sub !== userId) return undefined;

    const profile = await this.profileDAO.findFirst({ _id: new Types.ObjectId(profileId) });
    const result = sanitizeNotificationUpdate({
      update: notifications,
      current: profile?.settings?.notifications,
      role: userRole,
      department: profile?.employeeInfo?.department,
    });
    if ('error' in result) {
      throw new BadRequestError({ message: result.error });
    }
    return result.update;
  }

  private async processProfileUpdates(
    profileData: IProfileUpdateData,
    profileId: string,
    userId: string,
    cuid: string,
    userRole: IUserRoleType,
    currentuser: ICurrentUser,
    targetUid: string = currentuser.uid
  ): Promise<{ result: IProfileDocument | null; hasUpdates: boolean }> {
    const validation = ProfileValidations.profileUpdate.safeParse(profileData);
    if (!validation.success) {
      throw new BadRequestError({
        message: `Validation failed: ${validation.error.issues.map((i) => i.message).join(', ')}`,
      });
    }

    let hasUpdates = false;
    const validatedData: any = {};

    // Handle User model updates (separate collection, needs its own call)
    if (profileData.userInfo) {
      const userValidation = ProfileValidations.updateUserInfo.safeParse(profileData.userInfo);
      if (!userValidation.success) {
        throw new BadRequestError({
          message: `User info validation failed: ${userValidation.error.issues.map((i) => i.message).join(', ')}`,
        });
      }

      // Login email is only ever changed through the verified email-change flow
      const requestedEmail = userValidation.data.email?.trim().toLowerCase();
      const targetUser = requestedEmail
        ? await this.userDAO.findFirst({ uid: targetUid }, { populate: 'profile' })
        : null;
      if (requestedEmail && targetUser && requestedEmail !== targetUser.email.toLowerCase()) {
        await this.userService.requestEmailChange(cuid, currentuser, targetUser, requestedEmail);
        hasUpdates = true;
      }
    }

    // Validate and collect all profile updates
    if (profileData.personalInfo) {
      const personalValidation = ProfileValidations.updatePersonalInfo.safeParse(
        profileData.personalInfo
      );
      if (!personalValidation.success) {
        throw new BadRequestError({
          message: `Personal info validation failed: ${personalValidation.error.issues.map((i) => i.message).join(', ')}`,
        });
      }
      validatedData.personalInfo = personalValidation.data;
      hasUpdates = true;
    }

    if (profileData.settings) {
      const settingsValidation = ProfileValidations.updateSettings.safeParse(profileData.settings);
      if (!settingsValidation.success) {
        throw new BadRequestError({
          message: `Settings validation failed: ${settingsValidation.error.issues.map((i) => i.message).join(', ')}`,
        });
      }
      validatedData.settings = settingsValidation.data;

      // Sign-in method and GDPR choices belong to the account owner — never changeable by an admin
      if (currentuser.sub !== userId) {
        delete validatedData.settings.loginType;
        delete validatedData.settings.gdprSettings;
      }

      if (validatedData.settings.loginType === 'passkey') {
        const passkeys = await this.userDAO.getUserPasskeys(userId);
        if (passkeys.length === 0) {
          throw new BadRequestError({
            message: 'Register a passkey before choosing it as your login type.',
          });
        }
      }

      if (validatedData.settings.notifications) {
        validatedData.settings.notifications = await this.cleanNotificationUpdate(
          validatedData.settings.notifications,
          profileId,
          userId,
          userRole,
          currentuser
        );
      }
      hasUpdates = true;
    }

    if (profileData.profileMeta) {
      const metaValidation = ProfileValidations.updateProfileMeta.safeParse(
        profileData.profileMeta
      );
      if (!metaValidation.success) {
        throw new BadRequestError({
          message: `Profile meta validation failed: ${metaValidation.error.issues.map((i) => i.message).join(', ')}`,
        });
      }
      // Map profileMeta fields to settings for backward compatibility
      if (!validatedData.settings) {
        validatedData.settings = {};
      }
      if (metaValidation.data.lang) {
        validatedData.settings.lang = metaValidation.data.lang;
      }
      if (metaValidation.data.timeZone) {
        validatedData.settings.timeZone = metaValidation.data.timeZone;
      }
      hasUpdates = true;
    }

    let result: IProfileDocument | null = null;
    if (Object.keys(validatedData).length > 0) {
      const dotNotationData = buildDotNotation(validatedData);
      result = await this.profileDAO.updateById(profileId, { $set: dotNotationData });
    }

    // Handle role-specific updates (these go to different services/collections)
    if (profileData.employeeInfo) {
      const employeeResult = await this.updateEmployeeInfo(
        profileId,
        cuid,
        profileData.employeeInfo,
        userRole,
        currentuser.client.role
      );
      result = employeeResult.data;
      hasUpdates = true;
    }

    if (profileData.vendorInfo) {
      const vendorResult = await this.updateVendorInfo(
        profileId,
        cuid,
        profileData.vendorInfo,
        userRole,
        currentuser.sub
      );
      result = vendorResult.data;
      hasUpdates = true;
    }

    if (profileData.tenantInfo) {
      const tenantResult = await this.updateTenantInfo(cuid, profileId, profileData.tenantInfo);
      result = tenantResult.data;
      hasUpdates = true;
    }

    if (profileData.policies) {
      const policiesUpdate: Record<string, unknown> = {};
      if (profileData.policies.tos?.accepted !== undefined) {
        policiesUpdate['policies.tos.accepted'] = profileData.policies.tos.accepted;
        policiesUpdate['policies.tos.acceptedOn'] = profileData.policies.tos.accepted
          ? new Date()
          : null;
      }
      if (profileData.policies.marketing?.accepted !== undefined) {
        policiesUpdate['policies.marketing.accepted'] = profileData.policies.marketing.accepted;
        policiesUpdate['policies.marketing.acceptedOn'] = profileData.policies.marketing.accepted
          ? new Date()
          : null;
      }
      if (Object.keys(policiesUpdate).length > 0) {
        result = await this.profileDAO.updateById(profileId, { $set: policiesUpdate });
        hasUpdates = true;
      }
    }

    // Get the final updated profile if we made updates but don't have the result yet
    if (hasUpdates && !result) {
      result = await this.profileDAO.findFirst({ _id: new Types.ObjectId(profileId) });
    }

    return { result, hasUpdates };
  }

  async updateUserProfile(
    context: IRequestContext,
    profileData: IProfileUpdateData
  ): Promise<ISuccessReturnData<IProfileDocument>> {
    const { uid } = context.request.query;
    const { cuid } = context.request.params;
    const targetUid = uid ?? context.currentuser!.uid;
    try {
      const { profileId, userRole, userId } = await this.validateAndGetProfileContext(
        cuid,
        targetUid,
        context.currentuser!
      );

      // Immutable location guard: the account owner's location sets the payout country, so it
      // locks once a payment processor is set up. Everyone else's location is informational.
      if (profileData.personalInfo?.location !== undefined) {
        const client = await this.clientDAO.getClientByCuid(cuid);
        const isAccountOwner = client?.accountAdmin?.toString() === userId;
        const existingProfile = isAccountOwner
          ? await this.profileDAO.findFirst({ _id: new Types.ObjectId(profileId) })
          : null;
        if (
          existingProfile &&
          existingProfile.personalInfo?.location !== profileData.personalInfo.location
        ) {
          const processor = await this.paymentProcessorDAO.findFirst({ cuid, deletedAt: null });
          if (processor?.accountId) {
            throw new BadRequestError({
              message: t('client.errors.immutableFieldLocked'),
            });
          }
        }
      }

      const { result } = await this.processProfileUpdates(
        profileData,
        profileId,
        userId,
        cuid,
        userRole,
        context.currentuser!,
        targetUid
      );

      const finalProfile =
        result || (await this.profileDAO.findFirst({ _id: new Types.ObjectId(profileId) }));

      if (!finalProfile) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Profile' }),
        });
      }

      // Invalidate cached currentUser so the /me endpoint returns fresh data
      // (e.g. updated preferences.lang for locale switching).
      await this.authCache.invalidateCurrentUser(userId, cuid);

      // Invalidate user detail cache so the detail page returns fresh data
      // (e.g. when an admin updates a staff member's department).
      await this.userCache.invalidateUserDetail(cuid, targetUid);
      await this.signAvatar(finalProfile?.personalInfo?.avatar);

      return {
        success: true,
        data: finalProfile,
        message: t('common.success.updated', { resource: 'Profile' }),
      };
    } catch (error) {
      this.logger.error(`Error updating user profile for uid ${uid}:`, error);
      throw error;
    }
  }

  /**
   * Uploads the avatar file sent with a profile edit and saves it on the target user's profile
   * in the same request (after the edit's own permission checks have passed). Returns the
   * updated profile, or null when no avatar file was sent.
   */
  async saveUploadedAvatar(
    cuid: string,
    targetUid: string,
    files: ExtractedMediaFile[] | undefined,
    actorId: string
  ): Promise<IProfileDocument | null> {
    const avatarFile = files?.find((file) => file.fieldName.includes('avatar'));
    if (!avatarFile) return null;

    const uploads = await this.mediaUploadService.uploadRequestFiles(
      { scannedFiles: [avatarFile] },
      { resourceName: 'profile', resourceId: targetUid, fieldName: 'avatar', actorId }
    );

    let profile: IProfileDocument | null = null;
    try {
      ({ data: profile } = await this.updateAvatarInfo(targetUid, uploads));
    } finally {
      if (!profile) {
        await this.mediaUploadService.removeUploadedFiles(uploads).catch((error) => {
          this.logger.error({ error, targetUid }, 'Failed to remove avatar after failed save');
        });
      }
    }

    // The avatar shows in the navbar (/me) and on user pages
    await this.authCache.invalidateCurrentUser(profile!.user.toString(), cuid);
    await this.userCache.invalidateUserDetail(cuid, targetUid);
    await this.userCache.invalidateUserLists(cuid);
    // Only sent back in the response, never saved: give it a signed link like other reads
    await this.signAvatar(profile?.personalInfo?.avatar);
    return profile;
  }

  /** The bucket is private: swap a stored avatar url for a short-lived signed link, in place. */
  private async signAvatar(avatar: unknown): Promise<void> {
    const file = avatar as { url: string; key?: string } | undefined;
    if (file?.key) await this.s3Service.signFileUrls([file as { url: string; key: string }]);
  }

  /**
   * Update user avatar information from upload results
   */
  async updateAvatarInfo(
    userUid: string,
    uploadResults: Array<Pick<UploadResult, 'url' | 'filename' | 'key'>>
  ): Promise<ISuccessReturnData<IProfileDocument>> {
    try {
      if (!uploadResults || uploadResults.length === 0) {
        throw new BadRequestError({
          message: 'No upload results provided for avatar update',
        });
      }

      const avatarResult = uploadResults[0];
      const userToUpdate = await this.userDAO.findFirst({ uid: userUid }, { populate: 'profile' });
      if (!userToUpdate || !userToUpdate.profile) {
        throw new NotFoundError({
          message: t('user.errors.notFound'),
        });
      }

      // Get current avatar to handle deletion of old one
      const currentProfile = await this.profileDAO.findFirst({
        _id: new Types.ObjectId(userToUpdate.profile._id?.toString()),
      });
      const currentAvatar = currentProfile?.personalInfo?.avatar;

      const avatarUpdateData = {
        'personalInfo.avatar.url': avatarResult.url,
        'personalInfo.avatar.filename': avatarResult.filename,
        // The S3 key, so the file can be signed and later deleted
        'personalInfo.avatar.key': avatarResult.key,
      };

      const updatedProfile = await this.profileDAO.updateById(
        userToUpdate.profile._id?.toString(),
        {
          $set: avatarUpdateData,
        }
      );

      if (!updatedProfile) {
        throw new NotFoundError({
          message: t('common.errors.operationFailed', { action: 'update profile avatar' }),
        });
      }

      // Only once the new avatar is saved is the old file queued for deletion
      if (currentAvatar?.key) {
        await this.mediaUploadService.handleAvatarDeletion(currentAvatar, {
          key: avatarResult.key,
        });
      }

      this.logger.info(`Avatar updated for user ${userUid} - new avatar: ${avatarResult.filename}`);

      return {
        success: true,
        data: updatedProfile,
        message: t('common.success.updated', { resource: 'Avatar' }),
      };
    } catch (error) {
      this.logger.error(`Error updating avatar for user ${userUid}:`, error);
      throw error;
    }
  }

  private readonly onLeaseActivated = this.handleLeaseActivated.bind(this);
  private readonly onLeaseTerminated = this.handleLeaseTerminated.bind(this);

  /**
   * Setup event listeners for profile-related events
   */
  registerEventListeners(): void {
    this.emitterService.on(EventTypes.LEASE_ESIGNATURE_COMPLETED, this.onLeaseActivated);
    this.emitterService.on(EventTypes.LEASE_TERMINATED, this.onLeaseTerminated);
  }

  private async handleLeaseActivated(payload: any): Promise<void> {
    try {
      const { leaseId, tenantId, cuid, _coTenants } = payload;

      const tenantProfile = await this.profileDAO.findFirst({ user: tenantId });
      if (!tenantProfile) {
        this.logger.warn('Tenant profile not found', { tenantId });
        return;
      }

      const alreadyAdded = tenantProfile.tenantInfo?.activeLeases?.some(
        (lease: any) => lease.leaseId?.toString() === leaseId
      );

      if (alreadyAdded) {
        this.logger.info('Lease already added to tenant profile', {
          tenantId,
          leaseId,
        });
        return;
      }

      await this.profileDAO.update(
        { user: tenantId },
        {
          $addToSet: {
            'tenantInfo.activeLeases': {
              leaseId,
              cuid,
              confirmed: true,
              confirmedDate: new Date(),
            },
          },
        }
      );

      this.logger.info('Lease added to tenant profile', {
        tenantId,
        leaseId,
      });
    } catch (error) {
      this.logger.error('Error handling lease activation for profile', {
        error: error instanceof Error ? error.message : 'Unknown error',
        payload,
      });
    }
  }

  private async handleLeaseTerminated(payload: any): Promise<void> {
    try {
      const { leaseId, tenantId } = payload;

      const tenantProfile = await this.profileDAO.findFirst({ user: tenantId });
      if (!tenantProfile) {
        this.logger.warn('Tenant profile not found', { tenantId });
        return;
      }

      // Check if lease exists in activeLeases
      const hasLease = tenantProfile.tenantInfo?.activeLeases?.some(
        (lease: any) => lease.leaseId?.toString() === leaseId
      );

      if (!hasLease) {
        this.logger.info('Lease not found in tenant profile activeLeases', {
          tenantId,
          leaseId,
        });
        return;
      }

      // Remove from activeLeases using leaseId field
      await this.profileDAO.update(
        { user: tenantId },
        {
          $pull: {
            'tenantInfo.activeLeases': {
              leaseId: leaseId,
            },
          },
        }
      );

      this.logger.info('Lease removed from tenant profile activeLeases', {
        tenantId,
        leaseId,
      });
    } catch (error) {
      this.logger.error('Error handling lease termination for profile', {
        error: error instanceof Error ? error.message : 'Unknown error',
        payload,
      });
    }
  }

  /**
   * Get user notification preferences by user ID
   * Returns default preferences if user profile doesn't exist
   */
  /**
   * Preferences plus the categories this user may change (by role in this account
   * and, for staff, department) — the frontend renders exactly these.
   */
  async getNotificationSettingsView(
    userId: string,
    cuid: string
  ): Promise<
    ISuccessReturnData<{
      preferences: IProfileDocument['settings']['notifications'];
      categories: NotificationCategory[];
      sms: { phoneVerified: boolean; consented: boolean };
    }>
  > {
    const [preferences, user, profile] = await Promise.all([
      this.getUserNotificationPreferences(userId, cuid),
      this.userDAO.getUserById(userId),
      this.profileDAO.findFirst({ user: new Types.ObjectId(userId) }),
    ]);
    const connection = user?.cuids?.find((c) => c.cuid === cuid);
    const role = connection?.primaryRole ?? connection?.roles?.[0];

    return {
      success: true,
      message: t('common.success.retrieved', { resource: 'Notification preferences' }),
      data: {
        preferences: preferences.data,
        categories: getCategoriesForRole(role, profile?.employeeInfo?.department),
        sms: {
          phoneVerified: !!profile?.settings?.phoneVerification?.verified,
          consented: !!profile?.settings?.smsConsent?.consented,
        },
      },
    };
  }

  async getUserNotificationPreferences(
    userId: string,
    cuid: string
  ): Promise<ISuccessReturnData<IProfileDocument['settings']['notifications']>> {
    try {
      this.logger.info(`Getting notification preferences for user ${userId} in client ${cuid}`);

      const preferences = await this.profileDAO.getNotificationPreferences(userId);

      if (!preferences) {
        this.logger.warn(
          `No notification preferences found for user ${userId}, returning defaults`
        );
        const defaultPreferences: IProfileDocument['settings']['notifications'] = {
          ...DEFAULT_NOTIFICATION_SETTINGS,
        };

        return {
          success: true,
          message: t('common.success.retrieved', { resource: 'Default notification preferences' }),
          data: defaultPreferences,
        };
      }

      return {
        success: true,
        message: t('common.success.retrieved', { resource: 'Notification preferences' }),
        data: preferences,
      };
    } catch (error) {
      this.logger.error(`Error getting notification preferences for user ${userId}:`, error);
      throw error;
    }
  }

  async getProfileCompletion(
    cuid: string,
    userId: string,
    roles: IUserRoleType[]
  ): Promise<ISuccessReturnData<IProfileCompletion>> {
    const profile = await this.profileDAO.getProfileByUserId(userId);
    if (!profile) {
      return {
        success: false,
        message: t('common.errors.notFound', { resource: 'Profile' }),
        data: null as any,
      };
    }

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      return {
        success: false,
        message: t('common.errors.notFound', { resource: 'Client' }),
        data: null as any,
      };
    }

    let accountData;
    const isAdmin = roles.some((r) => [ROLES.SUPER_ADMIN, ROLES.ADMIN].includes(r as any));

    if (isAdmin) {
      const [subscription, processor, userStats, leaseCount] = await Promise.all([
        this.subscriptionDAO.findFirst({ cuid }),
        this.paymentProcessorDAO.findFirst({ cuid, deletedAt: null }),
        this.userDAO.getUserStats(cuid),
        this.leaseDAO.countDocuments({ cuid, deletedAt: null }),
      ]);

      accountData = {
        subscriptionActive: subscription?.status === 'active',
        propertyCount: subscription?.resourceTracker?.propertyCount ?? 0,
        unitCount: subscription?.resourceTracker?.unitCount ?? 0,
        hasPaymentProcessor: !!processor?.accountId,
        payoutsEnabled: !!processor?.payoutsEnabled,
        tenantCount: userStats?.tenants ?? 0,
        leaseCount,
      };
    }

    const data = computeProfileCompletion(profile, client, roles, accountData);
    return { success: true, data };
  }

  /**
   * Clean up event listeners when service is destroyed
   */
  destroy(): void {
    this.emitterService.off(EventTypes.LEASE_ESIGNATURE_COMPLETED, this.onLeaseActivated);
    this.emitterService.off(EventTypes.LEASE_TERMINATED, this.onLeaseTerminated);
    this.logger.info('Profile service event listeners removed');
  }
}
