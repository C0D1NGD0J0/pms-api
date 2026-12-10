import Logger from 'bunyan';
import { Response } from 'express';
import { createLogger } from '@utils/index';
import { httpStatusCodes } from '@utils/constants';
import { AppRequest } from '@interfaces/utils.interface';
import { UserService, SMSService } from '@services/index';
import { IUserRoleType } from '@shared/constants/roles.constants';
import { ITenantFilterOptions } from '@interfaces/user.interface';
import { ProfileService } from '@services/profile/profile.service';
import { QueueFactory } from '@services/queue/queueFactory.service';
import { IUserFilterOptions } from '@dao/interfaces/userDAO.interface';
import { UnauthorizedError, BadRequestError } from '@shared/customErrors';
import { MediaUploadService } from '@services/mediaUpload/mediaUpload.service';

export class UserController {
  private readonly log: Logger;
  private readonly smsService: SMSService;
  private readonly userService: UserService;
  private readonly queueFactory: QueueFactory;
  private readonly profileService: ProfileService;
  private readonly mediaUploadService: MediaUploadService;

  constructor({
    smsService,
    userService,
    queueFactory,
    profileService,
    mediaUploadService,
  }: {
    smsService: SMSService;
    userService: UserService;
    queueFactory: QueueFactory;
    profileService: ProfileService;
    mediaUploadService: MediaUploadService;
  }) {
    this.smsService = smsService;
    this.userService = userService;
    this.queueFactory = queueFactory;
    this.profileService = profileService;
    this.log = createLogger('UserController');
    this.mediaUploadService = mediaUploadService;
  }

  getClientUserInfo = async (req: AppRequest, res: Response) => {
    const { cuid, uid } = req.params;
    const result = await this.userService.getClientUserInfo(cuid, uid, req.context.currentuser);

    res.status(httpStatusCodes.OK).json(result);
  };

  getUsersByRole = async (req: AppRequest, res: Response) => {
    const { role } = req.params;
    const result = await this.userService.getUsersByRole(req.context, role as any);

    res.status(httpStatusCodes.OK).json(result);
  };

  getFilteredUsers = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const pagination = (req.query.pagination as any) || {};
    const filter = (req.query.filter as any) || {};

    // Parse role - handle comma-separated string
    let roles: IUserRoleType | IUserRoleType[] | undefined;
    if (filter.role) {
      if (typeof filter.role === 'string') {
        // Split comma-separated string: "staff,manager" → ["staff", "manager"]
        roles = filter.role.includes(',')
          ? filter.role.split(',').map((r: string) => r.trim() as IUserRoleType)
          : (filter.role as IUserRoleType);
      } else {
        roles = filter.role;
      }
    }

    const filterOptions: IUserFilterOptions = {
      role: roles,
      department: filter.department as string | undefined,
      status: filter.status as 'active' | 'inactive' | undefined,
      search: filter.search as string | undefined,
    };

    const page = pagination.page ? parseInt(pagination.page, 10) : 1;
    const limit = pagination.limit ? parseInt(pagination.limit, 10) : 10;

    const paginationOpts = {
      page,
      limit,
      sortBy: pagination.sort as string | undefined,
      sort: pagination.order as 'asc' | 'desc' | undefined,
      skip: (page - 1) * limit,
    };

    const result = await this.userService.getFilteredUsers(
      cuid as string,
      filterOptions,
      paginationOpts
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  getFilteredTenants = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const pagination = (req.query.pagination as any) || {};
    const filter = (req.query.filter as any) || {};

    let roles: IUserRoleType | IUserRoleType[] | undefined;
    if (filter.role) {
      if (typeof filter.role === 'string') {
        roles = filter.role.includes(',')
          ? filter.role.split(',').map((r: string) => r.trim() as IUserRoleType)
          : (filter.role as IUserRoleType);
      } else {
        roles = filter.role;
      }
    }

    const filterOptions: IUserFilterOptions = {
      role: roles,
      department: filter.department as string | undefined,
      status: filter.status as 'active' | 'inactive' | undefined,
      search: filter.search as string | undefined,
    };

    const page = pagination.page ? parseInt(pagination.page, 10) : 1;
    const limit = pagination.limit ? parseInt(pagination.limit, 10) : 10;

    const paginationOpts = {
      page,
      limit,
      sortBy: pagination.sort as string | undefined,
      sort: pagination.order as 'asc' | 'desc' | undefined,
      skip: (page - 1) * limit,
    };

    if (req.context.tenantDirectoryScope === 'assigned') {
      (filterOptions as ITenantFilterOptions).userIds =
        await this.userService.getTenantIdsOnAssignedProperties(
          cuid as string,
          req.context.currentuser!.sub
        );
    }

    const result = await this.userService.getTenantsByClient(
      cuid as string,
      filterOptions,
      paginationOpts
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  getAvailableTenantsForLease = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;

    const result = await this.userService.getAvailableTenantsForLease(cuid as string);

    res.status(httpStatusCodes.OK).json(result);
  };

  getUserStats = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid } = req.params;

    const result = await this.userService.getUserStats(cuid, {
      ...req.query,
    });

    res.status(httpStatusCodes.OK).json(result);
  };

  getUserProfile = async (req: AppRequest, res: Response): Promise<void> => {
    const { uid } = req.query as { uid: string | undefined };
    const result = await this.profileService.getUserProfileForEdit(req.context, uid);

    res.status(httpStatusCodes.OK).json(result);
  };

  updateUserProfile = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid } = req.params;
    const targetUid = (req.query.uid as string | undefined) ?? req.context.currentuser!.uid;

    // The avatar is uploaded only once the edit passes its checks, and saved in this request
    const result = await this.profileService.updateUserProfile(req.context, req.body);
    const profileWithAvatar = await this.profileService.saveUploadedAvatar(
      cuid,
      targetUid,
      req.scannedFiles,
      req.context.currentuser!.sub
    );

    res
      .status(httpStatusCodes.OK)
      .json(profileWithAvatar ? { ...result, data: profileWithAvatar } : result);
  };

  getNotificationPreferences = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid } = req.params;
    const { userId } = req.query as { userId: string };
    const targetUserId = userId || req.context.currentuser?.sub;

    if (!targetUserId) {
      res.status(httpStatusCodes.BAD_REQUEST).json({
        success: false,
        data: null,
        message: 'User ID is required',
      });
      return;
    }

    const result = await this.profileService.getNotificationSettingsView(targetUserId, cuid);
    res.status(httpStatusCodes.OK).json(result);
  };

  getTenantsStats = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const result = await this.userService.getTenantsStats(cuid, req.context.currentuser);

    res.status(httpStatusCodes.OK).json(result);
  };

  archiveUser = async (req: AppRequest, res: Response) => {
    const { cuid, uid } = req.params;
    const result = await this.userService.archiveUser(cuid, uid, req.context.currentuser);

    res.status(httpStatusCodes.OK).json(result);
  };

  getTenantUserInfo = async (req: AppRequest, res: Response) => {
    const { cuid, uid } = req.params;
    const result = await this.userService.getTenantUserInfo(cuid, uid, req.context);

    res.status(httpStatusCodes.OK).json(result);
  };

  getClientTenantDetails = async (req: AppRequest, res: Response) => {
    const { cuid, uid } = req.params;
    const { include } = req.query;

    let includeOptions: string[] | undefined;
    if (include) {
      if (Array.isArray(include)) {
        includeOptions = include as string[];
      } else if (typeof include === 'string') {
        includeOptions = [include];
      }
    }

    const result = await this.userService.getClientTenantDetails(
      cuid,
      uid,
      req.context.currentuser,
      includeOptions
    );

    res.status(httpStatusCodes.OK).json(result);
  };

  requestEmailChange = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, uid } = req.params;
    const result = await this.userService.requestEmailChange(
      cuid,
      req.context.currentuser!,
      uid,
      req.body.newEmail
    );
    res.status(httpStatusCodes.OK).json(result);
  };

  cancelEmailChange = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, uid } = req.params;
    const result = await this.userService.cancelEmailChange(cuid, req.context.currentuser!, uid);
    res.status(httpStatusCodes.OK).json(result);
  };

  updateTenantProfile = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, uid } = req.params;

    const result = await this.userService.updateTenantProfile(cuid, uid, req.body, req.context);
    const profileWithAvatar = await this.profileService.saveUploadedAvatar(
      cuid,
      uid,
      req.scannedFiles,
      req.context.currentuser!.sub
    );

    res.status(httpStatusCodes.OK).json(
      profileWithAvatar
        ? {
            ...result,
            data: {
              ...result.data,
              personalInfo: { avatar: profileWithAvatar.personalInfo?.avatar },
            },
          }
        : result
    );
  };

  deactivateTenant = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid, uid } = req.params;

    const result = await this.userService.deactivateTenant(cuid, uid, req.context);

    res.status(httpStatusCodes.OK).json(result);
  };

  /**
   * Initialize all queues for Bull Dashboard (development/testing only)
   */
  initializeQueues = async (req: AppRequest, res: Response): Promise<void> => {
    try {
      this.log.info('Initializing all queues via API request');
      const result = await this.queueFactory.initializeAllQueues();

      res.status(httpStatusCodes.OK).json({
        success: true,
        message: 'Queues initialized successfully',
        data: {
          initialized: {
            queues: result.queues,
            total: result.queues.length,
          },
          failed: result.failed.length > 0 ? result.failed : undefined,
        },
      });
    } catch (error) {
      this.log.error('Failed to initialize queues:', error);
      res.status(httpStatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: 'Failed to initialize queues',
        error: error.message,
      });
    }
  };

  getProfileCompletion = async (req: AppRequest, res: Response): Promise<void> => {
    const { cuid } = req.params;
    const currentuser = req.context?.currentuser;

    if (!currentuser?.sub) {
      throw new UnauthorizedError({ message: 'User not authenticated' });
    }

    if (currentuser.client.cuid !== cuid) {
      throw new BadRequestError({ message: 'Invalid client context' });
    }

    const roles = currentuser.client.role ? [currentuser.client.role as IUserRoleType] : [];
    const result = await this.profileService.getProfileCompletion(cuid, currentuser.sub, roles);

    if (!result.success) {
      res.status(httpStatusCodes.NOT_FOUND).json({ success: false, message: result.message });
      return;
    }

    res.status(httpStatusCodes.OK).json({ success: true, data: result.data });
  };

  // SMS endpoints
  sendPhoneOTP = async (req: AppRequest, res: Response): Promise<Response> => {
    const { cuid } = req.params;
    const { currentuser } = req.context;

    const result = await this.smsService.sendOTP(cuid, currentuser, req.body);
    return res.status(httpStatusCodes.OK).json(result);
  };

  verifyPhoneOTP = async (req: AppRequest, res: Response): Promise<Response> => {
    const { cuid } = req.params;
    const { currentuser } = req.context;

    const result = await this.smsService.verifyOTP(cuid, currentuser, req.body);
    return res.status(httpStatusCodes.OK).json(result);
  };

  completeTour = async (req: AppRequest, res: Response): Promise<Response> => {
    const { tourId } = req.body;
    if (!tourId || typeof tourId !== 'string') {
      throw new BadRequestError({ message: 'tourId is required' });
    }
    await this.profileService.completeTour(req.context.currentuser!.sub, tourId);
    return res.status(httpStatusCodes.OK).json({ success: true });
  };

  resetTours = async (req: AppRequest, res: Response): Promise<Response> => {
    await this.profileService.resetTours(req.context.currentuser!.sub);
    return res.status(httpStatusCodes.OK).json({ success: true });
  };

  updateSMSConsent = async (req: AppRequest, res: Response): Promise<Response> => {
    const { cuid } = req.params;
    const { currentuser } = req.context;

    const result = await this.smsService.updateSMSConsent(cuid, currentuser, req.body);
    return res.status(httpStatusCodes.OK).json({
      ...result,
      message: req.body.consent ? 'SMS consent granted' : 'SMS consent revoked',
    });
  };
}
