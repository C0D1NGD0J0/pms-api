import { Response } from 'express';
import { t } from '@shared/languages';
import { UnauthorizedError } from '@shared/customErrors';
import { ROLES } from '@shared/constants/roles.constants';
import { InvitationService, AuthService } from '@services/index';
import { ExtractedMediaFile, AppRequest } from '@interfaces/utils.interface';
import { parseColumnMappingField, httpStatusCodes, setAuthCookies } from '@utils/index';

interface IConstructor {
  invitationService: InvitationService;
  authService: AuthService;
}

export class InvitationController {
  private readonly invitationService: InvitationService;
  private readonly authService: AuthService;

  constructor({ invitationService, authService }: IConstructor) {
    this.invitationService = invitationService;
    this.authService = authService;
  }

  sendInvitation = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { cuid } = req.params;
    const invitationData = {
      personalInfo: req.body.personalInfo || {},
      metadata: {
        ...req.body.metadata,
        employeeInfo: req.body.employeeInfo || {},
        vendorInfo: req.body.vendorInfo || {},
        tenantInfo: req.body.tenantInfo || {},
        ...(req.body.ownerInfo ? { ownerInfo: req.body.ownerInfo } : {}),
      },
      role: req.body.role,
      status: req.body.status || 'pending',
      inviteeEmail: req.body.inviteeEmail,
    };

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    const result = await this.invitationService.dispatchInvitation(
      currentuser.sub,
      cuid,
      invitationData
    );

    res.status(httpStatusCodes.OK).json({
      success: result.success,
      message: result.message,
      data: {
        iuid: result.data.invitation.iuid,
        inviteeEmail: result.data.invitation.inviteeEmail,
        role: result.data.invitation.role,
        status: result.data.invitation.status,
        expiresAt: result.data.invitation.expiresAt,
      },
    });
  };

  updateInvitation = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;

    if (!currentuser) {
      return new UnauthorizedError({
        message: t('common.errors.unauthorized'),
      });
    }

    const { employeeInfo, vendorInfo, tenantInfo, ownerInfo, ...invitationFields } = req.body;
    const providedRoleInfo = Object.fromEntries(
      Object.entries({ employeeInfo, vendorInfo, tenantInfo, ownerInfo }).filter(
        ([, roleInfo]) => roleInfo !== undefined
      )
    );
    const invitationData = {
      ...invitationFields,
      metadata: { ...invitationFields.metadata, ...providedRoleInfo },
    };

    const result = await this.invitationService.updateInvitation(
      req.context,
      invitationData,
      currentuser
    );
    res.status(httpStatusCodes.OK).json(result);
  };

  validateInvitation = async (req: AppRequest, res: Response) => {
    const { token } = req.query;
    const { cuid } = req.params;

    const result = await this.invitationService.validateInvitationByToken(cuid, token as string);

    res.status(httpStatusCodes.OK).json(result);
  };

  acceptInvitation = async (req: AppRequest, res: Response) => {
    const { cuid, token } = req.params;
    const invitationData = { ...req.body, token };

    const result = await this.invitationService.acceptInvitation(cuid, invitationData);
    const loginResult = await this.authService.loginAfterInvitationSignup(
      result.data.user._id.toString(),
      cuid
    );

    res = setAuthCookies(
      {
        accessToken: loginResult.data.accessToken,
        refreshToken: loginResult.data.refreshToken,
        rememberMe: false,
      },
      res
    );

    res.status(httpStatusCodes.OK).json({
      success: true,
      message: result.message,
      data: {
        accounts: loginResult.data.accounts,
        activeAccount: loginResult.data.activeAccount,
      },
    });
  };

  declineInvitation = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const { token } = req.params;
    const { reason } = req.body;

    const result = await this.invitationService.declineInvitation(cuid, { token, reason });
    res.status(httpStatusCodes.OK).json(result);
  };

  revokeInvitation = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { iuid } = req.params;
    const { reason } = req.body;

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    const result = await this.invitationService.revokeInvitation(
      iuid,
      currentuser.sub,
      currentuser.client.cuid,
      reason
    );

    res.status(httpStatusCodes.OK).json({
      success: result.success,
      message: result.message,
      data: {
        iuid: result.data.iuid,
        status: result.data.status,
        revokedAt: result.data.revokedAt,
        revokeReason: result.data.revokeReason,
      },
    });
  };

  resendInvitation = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { iuid } = req.params;
    const { customMessage } = req.body;

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    const result = await this.invitationService.resendInvitation(
      { iuid, customMessage },
      currentuser.sub,
      currentuser.client.cuid
    );

    res.status(httpStatusCodes.OK).json({
      success: result.success,
      message: result.message,
      data: {
        iuid: result.data.invitation.iuid,
        remindersSent: result.data.invitation.metadata.remindersSent,
        lastReminderSent: result.data.invitation.metadata.lastReminderSent,
      },
    });
  };

  getInvitations = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { cuid } = req.params;
    const pagination = (req.query.pagination as any) || {};
    const filter = (req.query.filter as any) || {};

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    const query = {
      cuid,
      status: filter.status as any,
      role: filter.role as any,
      page: pagination.page ? parseInt(pagination.page, 10) : undefined,
      limit: pagination.limit ? parseInt(pagination.limit, 10) : undefined,
      sortBy: pagination.sort as any,
      sortOrder: pagination.order as any,
    };

    const result = await this.invitationService.getInvitations(req.context, query);

    res.status(httpStatusCodes.OK).json({
      success: result.success,
      message: result.message,
      data: result.data.items,
      pagination: result.data.pagination,
    });
  };

  getInvitationStats = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { cuid } = req.params;

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    const result = await this.invitationService.getInvitationStats(cuid, currentuser.sub);

    res.status(httpStatusCodes.OK).json({
      success: result.success,
      message: result.message,
      data: result.data,
    });
  };

  getInvitationById = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { iuid } = req.params;

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    // Get the invitation by iuid, scoped to the current client
    const invitation = await this.invitationService.getInvitationByIuid(
      iuid,
      currentuser.client.cuid
    );
    if (!invitation) {
      return res.status(httpStatusCodes.NOT_FOUND).json({
        success: false,
        message: t('invitation.errors.notFound'),
      });
    }

    res.status(httpStatusCodes.OK).json({
      success: true,
      message: t('invitation.success.retrieved'),
      data: invitation,
    });
  };

  getInvitationsByEmail = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { email } = req.params;

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    if (currentuser.email !== email) {
      // Check if user is an admin in any client - simplified check
      const hasAdminRole = currentuser.client.role === ROLES.ADMIN;
      if (!hasAdminRole) {
        return res.status(httpStatusCodes.FORBIDDEN).json({
          success: false,
          message: t('auth.errors.forbidden'),
        });
      }
    }

    res.status(httpStatusCodes.OK).json({
      success: true,
      message: 'Feature coming soon',
      data: [],
    });
  };

  getCsvTemplate = async (_req: AppRequest, res: Response) => {
    const csv = this.invitationService.getCsvTemplate();
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="user-invitation-template.csv"');
    res.status(httpStatusCodes.OK).send(csv);
  };

  getCsvImportFields = async (_req: AppRequest, res: Response) => {
    const result = this.invitationService.getCsvImportFields();
    res.status(httpStatusCodes.OK).json({ success: true, data: result });
  };

  validateInvitationCsv = async (req: AppRequest, res: Response) => {
    const { cuid } = req.params;
    const { currentuser } = req.context;

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    if (!req.scannedFiles) {
      return res.status(httpStatusCodes.BAD_REQUEST).json({
        success: false,
        message: t('invitation.errors.noCsvFileUploaded'),
      });
    }

    const csvFile: ExtractedMediaFile = req.scannedFiles[0];
    const result = await this.invitationService.validateInvitationCsv(
      cuid,
      csvFile,
      currentuser,
      parseColumnMappingField(req.body?.columnMapping)
    );
    res.status(httpStatusCodes.OK).json(result);
  };

  importInvitationsFromCsv = async (req: AppRequest, res: Response) => {
    if (!req.scannedFiles) {
      return res.status(httpStatusCodes.BAD_REQUEST).json({
        success: false,
        message: t('invitation.errors.noCsvFileUploaded'),
      });
    }

    const csvFile: ExtractedMediaFile = req.scannedFiles[0];
    const result = await this.invitationService.importInvitationsFromCsv(
      req.context,
      csvFile.path,
      parseColumnMappingField(req.body?.columnMapping)
    );
    res.status(httpStatusCodes.OK).json(result);
  };

  processPendingInvitations = async (req: AppRequest, res: Response) => {
    const { currentuser } = req.context;
    const { cuid } = req.params;
    const { timeline, role, limit, dry_run } = req.query;

    if (!currentuser) {
      return res.status(httpStatusCodes.UNAUTHORIZED).json({
        success: false,
        message: t('common.errors.unauthorized'),
      });
    }

    const result = await this.invitationService.processPendingInvitations(cuid, currentuser.sub, {
      timeline: timeline as string,
      role: role as string,
      limit: limit ? parseInt(limit as string) : undefined,
      dryRun: dry_run === 'true' || dry_run === '1',
    });

    res.status(httpStatusCodes.OK).json({
      success: result.success,
      message: result.message,
      data: result.data,
    });
  };
}
