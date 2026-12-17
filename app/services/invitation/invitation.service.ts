import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { envVariables } from '@shared/config';
import { QueueFactory } from '@services/queue';
import { UserCache } from '@caching/user.cache';
import { ProfileService } from '@services/profile';
import { SSEService } from '@services/sse/sse.service';
import { MailType } from '@interfaces/utils.interface';
import { ICurrentUser } from '@interfaces/user.interface';
import { InvitationQueue, EmailQueue } from '@queues/index';
import { EventEmitterService } from '@services/eventEmitter';
import { getUidsByUserId } from '@services/property/propertyHelpers';
import { iterateInPages, createLogger, JOB_NAME } from '@utils/index';
import { SHORT_UID_REGEX } from '@shared/validations/UtilsValidation';
import { FacilityService } from '@services/facility/facility.service';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { InvitationValidations } from '@shared/validations/InvitationValidation';
import { PaymentGatewayService, VendorService, UserService } from '@services/index';
import { EmailFailedPayload, EmailSentPayload, EventTypes } from '@interfaces/events.interface';
import { ROLE_VALIDATION, ROLE_GROUPS, IUserRole, ROLES } from '@shared/constants/roles.constants';
import {
  ISuccessReturnData,
  ExtractedMediaFile,
  IRequestContext,
} from '@interfaces/utils.interface';
import {
  getInvitationImportFieldsResponse,
  isKnownInvitationImportField,
  InvitationCsvProcessor,
} from '@services/csv';
import {
  PaymentProcessorDAO,
  PropertyUnitDAO,
  InvitationDAO,
  PropertyDAO,
  ProfileDAO,
  ClientDAO,
  UserDAO,
} from '@dao/index';
import {
  ServiceUnavailableError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
} from '@shared/customErrors';
import {
  IInvitationAcceptance,
  ISendInvitationResult,
  IResendInvitationData,
  IInvitationListQuery,
  IInvitationDocument,
  IInvitationStats,
  IInvitationData,
} from '@interfaces/invitation.interface';

interface IConstructor {
  invitationCsvProcessor: InvitationCsvProcessor;
  paymentGatewayService: PaymentGatewayService;
  paymentProcessorDAO: PaymentProcessorDAO;
  emitterService: EventEmitterService;
  // Owner invitations: the unit they own, and optional facility billing; optional for tests
  propertyUnitDAO?: PropertyUnitDAO;
  facilityService?: FacilityService;
  profileService: ProfileService;
  invitationDAO: InvitationDAO;
  vendorService: VendorService;
  queueFactory: QueueFactory;
  propertyDAO?: PropertyDAO;
  userService: UserService;
  subscriptionService: any;
  sseService: SSEService;
  profileDAO: ProfileDAO;
  clientDAO: ClientDAO;
  userCache: UserCache;
  userDAO: UserDAO;
  leaseDAO: any;
}

const RESENDABLE_INVITATION_STATUSES: string[] = ['draft', 'pending', 'sent'];

export class InvitationService {
  private readonly log: Logger;
  private readonly invitationDAO: InvitationDAO;
  private readonly sseService: SSEService;
  private readonly invitationCsvProcessor: InvitationCsvProcessor;
  private readonly queueFactory: QueueFactory;
  private readonly userDAO: UserDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly clientDAO: ClientDAO;
  private readonly emitterService: EventEmitterService;
  private readonly profileService: ProfileService;
  private readonly vendorService: VendorService;
  private readonly userService: UserService;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly paymentGatewayService: PaymentGatewayService;
  private readonly leaseDAO: any;
  private readonly subscriptionService: any;
  private readonly userCache: UserCache;
  private readonly propertyUnitDAO?: PropertyUnitDAO;
  private readonly facilityService?: FacilityService;
  private readonly propertyDAO?: PropertyDAO;

  constructor({
    invitationDAO,
    invitationCsvProcessor,
    queueFactory,
    userDAO,
    profileDAO,
    clientDAO,
    emitterService,
    profileService,
    vendorService,
    userService,
    userCache,
    leaseDAO,
    subscriptionService,
    paymentProcessorDAO,
    paymentGatewayService,
    sseService,
    propertyUnitDAO,
    facilityService,
    propertyDAO,
  }: IConstructor) {
    this.userDAO = userDAO;
    this.clientDAO = clientDAO;
    this.queueFactory = queueFactory;
    this.profileDAO = profileDAO;
    this.subscriptionService = subscriptionService;
    this.invitationDAO = invitationDAO;
    this.invitationCsvProcessor = invitationCsvProcessor;
    this.emitterService = emitterService;
    this.profileService = profileService;
    this.vendorService = vendorService;
    this.userService = userService;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.paymentGatewayService = paymentGatewayService;
    this.userCache = userCache;
    this.leaseDAO = leaseDAO;
    this.sseService = sseService;
    this.propertyUnitDAO = propertyUnitDAO;
    this.facilityService = facilityService;
    this.propertyDAO = propertyDAO;
    this.log = createLogger('InvitationService');
  }

  async sendInvitation(
    inviterUserId: string,
    cuid: string,
    invitationData: IInvitationData
  ): Promise<ISuccessReturnData<ISendInvitationResult>> {
    try {
      const validatedData = InvitationValidations.sendInvitation.parse(invitationData);
      return await this.dispatchInvitation(inviterUserId, cuid, validatedData as IInvitationData);
    } catch (error) {
      this.log.error({ error }, 'Error sending invitation');
      throw error;
    }
  }

  /**
   * Creates an invitation from already-validated data and, unless it's a draft,
   * emails it. Shared by the single-invite endpoint and the CSV import worker so
   * both apply the same permission, duplicate, seat and tenant-cap rules and the
   * same bookkeeping (INVITATION_SENT for seat counting, client branding on the email).
   */
  async dispatchInvitation(
    inviterUserId: string,
    cuid: string,
    validatedData: IInvitationData
  ): Promise<ISuccessReturnData<ISendInvitationResult>> {
    await this.validateInviterPermissions(inviterUserId, cuid, validatedData.role);

    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    await this.assertLinkedVendorConnected(cuid, validatedData);
    await this.assertSupervisorIsEmployee(cuid, validatedData);
    if (validatedData.role === ROLES.OWNER) {
      // The form sends ownerInfo top-level, like the other role info; it's stored in metadata
      const ownerInfo = validatedData.metadata?.ownerInfo ?? (validatedData as any).ownerInfo;
      await this.assertOwnerUnitAvailable(cuid, client._id, ownerInfo);
      validatedData = {
        ...validatedData,
        metadata: { ...validatedData.metadata, ownerInfo } as IInvitationData['metadata'],
      };
    }

    if (!client.isVerified && validatedData.role === ROLES.TENANT) {
      const pendingTenantInvitations = await this.invitationDAO.countDocuments({
        clientId: client._id,
        role: IUserRole.TENANT,
        status: 'pending',
      });
      if (pendingTenantInvitations >= 5) {
        throw new BadRequestError({ message: t('invitation.errors.unverifiedTenantLimit') });
      }
    }

    const inviterUser = await this.userDAO.getUserById(inviterUserId);
    if (!inviterUser) {
      throw new UnauthorizedError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    if (inviterUser.email.toLowerCase() === validatedData.inviteeEmail.toLowerCase()) {
      throw new BadRequestError({
        message: t('invitation.errors.cannotInviteYourself'),
      });
    }

    const existingInvitation = await this.invitationDAO.findPendingInvitation(
      validatedData.inviteeEmail,
      client.id
    );

    if (existingInvitation) {
      throw new ConflictError({
        message: t('invitation.errors.pendingInvitationExists'),
      });
    }

    const existingUser = await this.userDAO.getUserWithClientAccess(
      validatedData.inviteeEmail,
      client.cuid
    );

    if (existingUser) {
      throw new ConflictError({
        message: t('invitation.errors.userAlreadyHasAccess'),
      });
    }

    // Check seat availability for employee roles
    const EMPLOYEE_ROLES = ['super-admin', 'admin', 'manager', 'staff'];
    if (EMPLOYEE_ROLES.includes(validatedData.role)) {
      try {
        const seatInfo = await this.subscriptionService.getAvailableSeats(cuid);

        if (seatInfo.availableSeats <= 0) {
          const canPurchase = seatInfo.canPurchaseMore;
          const message = canPurchase
            ? t('invitation.errors.seatLimitCanPurchase', {
                totalAllowed: seatInfo.totalAllowed,
                includedSeats: seatInfo.includedSeats,
                additionalSeats: seatInfo.additionalSeats,
                purchasable: seatInfo.maxAdditionalSeats - seatInfo.additionalSeats,
              })
            : t('invitation.errors.seatLimitUpgrade', { totalAllowed: seatInfo.totalAllowed });

          throw new BadRequestError({ message });
        }
      } catch (error) {
        if (error instanceof BadRequestError) {
          throw error;
        }
        this.log.error({ error, cuid }, 'Error checking seat availability');
        // Don't block invitation if seat check fails - let event handler handle it
      }
    }

    const invitation = await this.invitationDAO.createInvitation(
      validatedData,
      inviterUserId,
      client.id
    );

    const isDraft = validatedData.status === 'draft';
    let emailData: any = null;

    if (!isDraft) {
      const inviter = await this.userDAO.getUserById(inviterUserId, {
        populate: 'profile',
      });

      emailData = {
        to: validatedData.inviteeEmail,
        subject: t('email.invitation.subject', {
          companyName: client.displayName || client.companyProfile?.legalEntityName || 'Company',
        }),
        client: {
          cuid: client.cuid,
          id: client.id,
        },
        emailType: MailType.INVITATION,
        data: {
          role: validatedData.role,
          expiresAt: invitation.expiresAt,
          customMessage: validatedData.metadata?.inviteMessage || '',
          inviterName: inviter?.profile?.fullname || inviter?.email || 'Team Member',
          companyName: client.displayName || client.companyProfile?.legalEntityName || 'Company',
          inviteeName: `${validatedData.personalInfo.firstName} ${validatedData.personalInfo.lastName}`,
          invitationUrl: `${envVariables.FRONTEND.URL}/invite/${cuid}/?token=${invitation.invitationToken}`,
        },
      };

      const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
      try {
        await emailQueue.addToEmailQueue(JOB_NAME.INVITATION_JOB, {
          ...emailData,
          invitationId: invitation._id.toString(),
        } as any);
      } catch (error) {
        // No email went out, so don't count it as sent (INVITATION_SENT uses a seat). Keep it
        // as a draft the inviter can resend, and let the caller report it (a row error in CSV).
        this.log.error(
          { error, invitationId: invitation._id.toString(), cuid },
          'Failed to queue invitation email; saved as draft'
        );
        await this.invitationDAO.updateById(invitation._id.toString(), {
          $set: { status: 'draft' },
        });
        throw new ServiceUnavailableError({
          message: t('invitation.errors.emailNotQueued', { email: validatedData.inviteeEmail }),
        });
      }

      this.emitterService.emit(EventTypes.INVITATION_SENT, {
        invitationId: invitation._id.toString(),
        inviteeEmail: validatedData.inviteeEmail,
        clientId: client.id,
        role: validatedData.role,
        cuid,
      });
    } else {
      this.log.info(
        `Draft invitation created for ${validatedData.inviteeEmail} for client ${cuid}`
      );
    }

    return {
      success: true,
      data: { invitation, emailData },
      message: isDraft
        ? t('invitation.success.draftCreated', { email: validatedData.inviteeEmail })
        : t('invitation.success.sent', { email: validatedData.inviteeEmail }),
    };
  }

  async updateInvitation(
    context: IRequestContext,
    invitationData: IInvitationData,
    currentuser: ICurrentUser
  ): Promise<ISuccessReturnData<ISendInvitationResult>> {
    const { cuid, iuid } = context.request.params;
    const updaterUserId = currentuser.sub;
    if (!cuid || !iuid) {
      throw new BadRequestError({ message: t('invitation.errors.missingParams') });
    }

    try {
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      const existingInvitation = await this.invitationDAO.findByIuid(iuid, client.id);
      if (!existingInvitation) {
        throw new NotFoundError({ message: t('invitation.errors.notFound') });
      }

      if (existingInvitation.status !== 'draft') {
        throw new BadRequestError({
          message: t('invitation.errors.canOnlyEditDraft'),
        });
      }

      const updaterUser = await this.userDAO.getUserById(updaterUserId);
      if (!updaterUser) {
        throw new UnauthorizedError({ message: t('common.errors.notFound', { resource: 'User' }) });
      }

      if (updaterUser.email.toLowerCase() === invitationData.inviteeEmail.toLowerCase()) {
        throw new BadRequestError({
          message: t('invitation.errors.cannotInviteYourself'),
        });
      }

      if (existingInvitation.inviteeEmail !== invitationData.inviteeEmail.toLowerCase()) {
        const conflictingInvitation = await this.invitationDAO.findPendingInvitation(
          invitationData.inviteeEmail,
          client.id
        );

        if (conflictingInvitation && conflictingInvitation.iuid !== iuid) {
          throw new ConflictError({
            message: t('invitation.errors.pendingInvitationExists'),
          });
        }

        const existingUser = await this.userDAO.getUserWithClientAccess(
          invitationData.inviteeEmail,
          client.cuid
        );

        if (existingUser) {
          throw new ConflictError({
            message: t('invitation.errors.userAlreadyHasAccess'),
          });
        }
      }

      await this.assertLinkedVendorConnected(cuid, invitationData);
      await this.assertSupervisorIsEmployee(cuid, invitationData);

      const updatedInvitation = await this.invitationDAO.updateInvitation(
        iuid,
        client.id,
        invitationData
      );

      if (!updatedInvitation) {
        throw new BadRequestError({ message: t('invitation.errors.updateFailed') });
      }

      this.log.info(`Invitation ${iuid} updated for client ${cuid}`);

      return {
        success: true,
        data: { invitation: updatedInvitation, emailData: null },
        message: t('invitation.success.updated', { email: invitationData.inviteeEmail }),
      };
    } catch (error) {
      this.log.error({ error }, 'Error updating invitation');
      throw error;
    }
  }

  /**
   * A vendor team-member invitation must name (by vuid) a vendor organisation connected to this
   * client — that vuid becomes the member's linkedVendorUid on acceptance.
   */
  private async assertLinkedVendorConnected(
    cuid: string,
    invitationData: Pick<IInvitationData, 'role' | 'linkedVendorUid'>
  ): Promise<void> {
    const vuid = invitationData.linkedVendorUid;
    if (invitationData.role !== ROLES.VENDOR || !vuid) return;

    const vendor = await this.vendorService.getVendorByVuid(vuid);
    if (!vendor) {
      throw new BadRequestError({ message: t('invitation.csv.vendorNotFound', { vuid }) });
    }

    const connection = vendor.connectedClients?.find((cc: any) => cc.cuid === cuid);
    if (!connection?.isConnected) {
      throw new BadRequestError({ message: t('invitation.csv.vendorNotConnected', { vuid }) });
    }
  }

  /**
   * employeeInfo.reportsTo names the supervisor by uid; it must be an active employee of this
   * client. The uid is kept in the invitation and resolved to the user on acceptance.
   */
  /**
   * The unit named on an owner invite: it must exist in this client and have no linked owner
   * yet, and no other owner invite may be waiting for it.
   */
  private async assertOwnerUnitAvailable(
    cuid: string,
    clientId: Types.ObjectId,
    ownerInfo?: { propertyId: string; unitId: string }
  ): Promise<void> {
    const unit = await this.findOwnerInviteUnit(cuid, ownerInfo);
    if (unit.unitOwner?.user) {
      throw new ConflictError({ message: t('invitation.errors.unitAlreadyHasOwner') });
    }
    const pendingForUnit = await this.invitationDAO.countDocuments({
      clientId,
      role: IUserRole.OWNER,
      status: { $in: ['draft', 'pending', 'sent'] },
      'metadata.ownerInfo.unitId': ownerInfo!.unitId,
    });
    if (pendingForUnit > 0) {
      throw new ConflictError({ message: t('invitation.errors.unitOwnerInvitePending') });
    }
  }

  private async findOwnerInviteUnit(
    cuid: string,
    ownerInfo?: { propertyId: string; unitId: string }
  ) {
    const property =
      ownerInfo?.propertyId &&
      (await this.propertyDAO?.findFirst({ pid: ownerInfo.propertyId, cuid, deletedAt: null }));
    const unit =
      property &&
      (await this.propertyUnitDAO?.findFirst(
        { puid: ownerInfo!.unitId, propertyId: property._id, cuid, deletedAt: null },
        { select: '+unitOwner' }
      ));
    if (!unit) {
      throw new NotFoundError({ message: t('invitation.errors.ownerUnitNotFound') });
    }
    return unit;
  }

  /**
   * Links the new owner to their unit, inside the acceptance transaction. The filter only
   * matches a unit with no owner yet, so two accepted invites can't both claim it.
   */
  private async linkOwnerToUnit(
    cuid: string,
    invitation: IInvitationDocument,
    userId: Types.ObjectId,
    session: any
  ): Promise<void> {
    const ownerInfo = invitation.metadata?.ownerInfo;
    const name =
      `${invitation.personalInfo?.firstName ?? ''} ${invitation.personalInfo?.lastName ?? ''}`.trim();
    // The unit was checked when the invite was sent; one guarded write links it
    const linked = await this.propertyUnitDAO!.update(
      { puid: ownerInfo?.unitId, cuid, deletedAt: null, 'unitOwner.user': null },
      {
        $set: {
          'unitOwner.user': userId,
          'unitOwner.email': invitation.inviteeEmail,
          ...(name ? { 'unitOwner.name': name } : {}),
          ...(invitation.personalInfo?.phoneNumber
            ? { 'unitOwner.phone': invitation.personalInfo.phoneNumber }
            : {}),
        },
      },
      {},
      session
    );
    if (!linked) {
      // Only on failure: tell a removed unit (throws NotFound) from one already owned
      await this.findOwnerInviteUnit(cuid, ownerInfo);
      throw new ConflictError({ message: t('invitation.errors.unitAlreadyHasOwner') });
    }
  }

  /**
   * Starts facility billing for a newly linked owner when the PM asked for it on the invite.
   * Never fails the acceptance: if the wallet isn't available the PM can switch it on later.
   */
  private async startOwnerFacilityBilling(
    cuid: string,
    invitation: IInvitationDocument
  ): Promise<void> {
    const ownerInfo = invitation.metadata?.ownerInfo;
    if (!ownerInfo?.enableFacilityBilling || !this.facilityService) return;
    try {
      if (!(await this.facilityService.isAvailableForClient(cuid))) return;
      await this.facilityService.updateOwnerBilling(
        cuid,
        ownerInfo.unitId,
        { enabled: true },
        invitation.invitedBy.toString()
      );
    } catch (error) {
      this.log.warn(
        { error, cuid, puid: ownerInfo.unitId },
        'Could not start facility billing for the new owner'
      );
    }
  }

  private async assertSupervisorIsEmployee(
    cuid: string,
    invitationData: Pick<IInvitationData, 'metadata'>
  ): Promise<void> {
    const supervisorUid = invitationData.metadata?.employeeInfo?.reportsTo;
    if (!supervisorUid) return;
    await this.userService.resolveSupervisorId(cuid, String(supervisorUid));
  }

  /**
   * Invitation responses name the supervisor by uid. Older invitations stored the
   * supervisor's ObjectId, so swap those for the uid (or drop an unknown one).
   */
  private async exposeSupervisorUids(invitations: IInvitationDocument[]): Promise<void> {
    const hasLegacySupervisorRef = (invitation: IInvitationDocument) => {
      const reportsTo = invitation.metadata?.employeeInfo?.reportsTo;
      return !!reportsTo && !SHORT_UID_REGEX.test(String(reportsTo));
    };
    const legacyInvitations = invitations.filter(hasLegacySupervisorRef);
    if (legacyInvitations.length === 0) return;

    const uidsById = await getUidsByUserId(
      this.userDAO,
      legacyInvitations.map((invitation) => String(invitation.metadata.employeeInfo!.reportsTo))
    );
    for (const invitation of legacyInvitations) {
      const employeeInfo = invitation.metadata.employeeInfo!;
      invitation.metadata.employeeInfo = {
        ...employeeInfo,
        reportsTo: uidsById.get(String(employeeInfo.reportsTo)),
      };
    }
  }

  /**
   * Validate invitation token and retrieve client data
   */
  private async validateInvitationAndClient(
    cuid: string,
    token: string
  ): Promise<{ invitation: IInvitationDocument; client: any; linkedVendorUid?: string }> {
    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const invitation = await this.invitationDAO.findByToken(token, client.id);
    if (!invitation || !invitation.isValid()) {
      throw new BadRequestError({ message: t('invitation.errors.invalidOrExpired') });
    }

    const linkedVendorUid =
      invitation.linkedVendorUid && invitation.role === ROLES.VENDOR
        ? invitation.linkedVendorUid.toString()
        : undefined;

    return { invitation, client, linkedVendorUid };
  }

  /**
   * Handle user creation or linking based on existence (delegated to UserService)
   */
  private async processUserForInvitation(
    invitation: IInvitationDocument,
    invitationData: IInvitationAcceptance,
    client: any,
    cuid: string,
    linkedVendorUid?: string,
    session?: any
  ): Promise<any> {
    return await this.userService.processUserForClientInvitation(
      invitation,
      invitationData,
      {
        id: client.id.toString(),
        cuid,
        displayName: client.displayName || client.companyProfile?.legalEntityName,
      },
      linkedVendorUid,
      session
    );
  }

  /**
   * Complete invitation acceptance and initialize role info
   */
  private async finalizeInvitationAcceptance(
    result: { user: any; invitation: IInvitationDocument },
    cuid: string
  ): Promise<void> {
    const vendorEntityData = await this.buildVendorEntityDataForAcceptance(result);
    const isVendorTeamMember =
      result.invitation.role === ROLES.VENDOR && !!result.invitation.linkedVendorUid;
    const metadata = {
      employeeInfo: result.invitation.metadata?.employeeInfo,
      vendorInfo: result.invitation.metadata?.vendorInfo,
      ...(vendorEntityData && { isPrimaryVendor: true, vendorEntityData }),
      // Records the vendor link on the profile too (profile.vendorInfo.linkedVendorUid)
      ...(isVendorTeamMember && { isVendorTeamMember }),
    };

    await this.profileService.initializeRoleInfo(
      result.user._id.toString(),
      cuid,
      result.invitation.role,
      result.invitation.linkedVendorUid?.toString(),
      metadata
    );

    if (result.invitation.linkedVendorUid && result.invitation.role === ROLES.VENDOR) {
      this.log.info(
        `Vendor link established from primary vendor ${result.invitation.linkedVendorUid} to new user ${result.user._id}`
      );
    }

    if (result.invitation.role === ROLES.TENANT) {
      await this.createTenantPaymentCustomer(result.user, cuid);
    }

    if (result.invitation.role === ROLES.OWNER) {
      await this.startOwnerFacilityBilling(cuid, result.invitation);
    }

    try {
      await this.userCache.invalidateUserDetail(cuid, result.user.uid);
      await this.userCache.invalidateUserLists(cuid);
    } catch (err) {
      this.log.warn({ err, cuid }, 'Cache invalidation failed after invitation finalization');
    }
  }

  /**
   * A primary-vendor invitation (no linkedVendorUid) carries the business details entered by the
   * inviter in metadata.vendorInfo — map them onto the vendor entity created at acceptance.
   * Skipped for team members and for users who already own a vendor entity.
   */
  private async buildVendorEntityDataForAcceptance(result: {
    user: any;
    invitation: IInvitationDocument;
  }): Promise<Record<string, unknown> | undefined> {
    const { invitation, user } = result;
    const vendorInfo = invitation.metadata?.vendorInfo as Record<string, any> | undefined;
    if (invitation.role !== ROLES.VENDOR || invitation.linkedVendorUid) return undefined;
    if (!vendorInfo?.companyName) return undefined;

    const existingVendor = await this.vendorService.getVendorByUserId(user._id.toString());
    if (existingVendor) return undefined;

    return {
      companyName: vendorInfo.companyName,
      businessType: vendorInfo.businessType || 'professional_services',
      registrationNumber: vendorInfo.registrationNumber,
      taxId: vendorInfo.taxId,
      yearsInBusiness: vendorInfo.yearsInBusiness,
      servicesOffered: vendorInfo.servicesOffered,
      serviceAreas: vendorInfo.serviceAreas,
      insuranceInfo: vendorInfo.insuranceInfo,
      contactPerson: vendorInfo.contactPerson,
    };
  }

  private async createTenantPaymentCustomer(user: any, cuid: string): Promise<void> {
    try {
      // Paystack accounts have no customer object; the card is saved on the first card payment
      const provider = await this.paymentGatewayService.getProviderForClient?.(cuid);
      if (provider === IPaymentGatewayProvider.PAYSTACK) return;

      const existingProfile = await this.profileDAO.findFirst({ user: user._id });
      const existingCustomerId =
        existingProfile?.tenantInfo?.paymentGatewayCustomers?.get('platform');

      if (existingCustomerId) {
        this.log.info(
          { cuid, userId: user._id, customerId: existingCustomerId },
          'Platform Stripe customer already exists — skipping'
        );
        return;
      }

      const result = await this.paymentGatewayService.createCustomer({
        provider: IPaymentGatewayProvider.STRIPE,
        email: user.email,
      });

      if (!result.success || !result.data) {
        this.log.warn(
          { cuid, userId: user._id },
          'Stripe customer creation returned no data — skipping'
        );
        return;
      }

      // MongoDB cannot $set nested paths through a null parent document
      await this.profileDAO.update(
        { user: user._id, tenantInfo: null },
        { $set: { tenantInfo: {} } }
      );

      await this.profileDAO.update(
        { user: user._id },
        {
          $set: {
            ['tenantInfo.paymentGatewayCustomers.platform']: result.data.customerId,
          },
        }
      );

      this.log.info(
        { cuid, userId: user._id, customerId: result.data.customerId },
        'Platform Stripe customer created for tenant'
      );
    } catch (error) {
      this.log.error(
        { error, cuid, userId: user._id },
        'Error creating Stripe customer — invitation accepted without customer record'
      );
    }
  }

  async acceptInvitation(
    cuid: string,
    invitationData: IInvitationAcceptance
  ): Promise<ISuccessReturnData<{ user: any; invitation: IInvitationDocument }>> {
    const { invitation, client, linkedVendorUid } = await this.validateInvitationAndClient(
      cuid,
      invitationData.token
    );

    const session = await this.invitationDAO.startSession();
    const result = await this.invitationDAO.withTransaction(session, async (session) => {
      const user = await this.processUserForInvitation(
        invitation,
        invitationData,
        client,
        cuid,
        linkedVendorUid,
        session
      );

      if (!user) {
        throw new BadRequestError({
          message: t('common.errors.operationFailed', { action: 'create user account' }),
        });
      }

      await this.invitationDAO.acceptInvitation(invitationData.token, user._id.toString(), session);

      if (invitation.role === 'tenant') {
        await this.migrateLeasesFromInvitationToUser(invitation._id, user._id, session);
      } else if (invitation.role === ROLES.OWNER) {
        await this.linkOwnerToUnit(cuid, invitation, user._id, session);
      }

      return { user, invitation };
    });

    await this.finalizeInvitationAcceptance(result, cuid);

    // Record explicit consent on the user document when provided via the invitation acceptance consent step
    if (invitationData.firstName || invitationData.lastName) {
      const acceptedBy =
        `${invitationData.firstName ?? ''} ${invitationData.lastName ?? ''}`.trim();
      await this.userDAO.update(
        { _id: result.user._id },
        { $set: { consent: { acceptedOn: new Date(), acceptedBy } } }
      );
    }

    // Emit invitation accepted event for seat tracking (only for employee roles)
    if (client) {
      this.emitterService.emit(EventTypes.INVITATION_ACCEPTED, {
        invitationId: invitation._id.toString(),
        inviteeEmail: invitation.inviteeEmail,
        clientId: client.id,
        role: invitation.role,
        cuid,
      });
    }

    try {
      await this.userCache.invalidateUserDetail(cuid, result.user.uid);
      await this.userCache.invalidateUserLists(cuid);
    } catch (err) {
      this.log.warn({ err, cuid }, 'Cache invalidation failed after invitation acceptance');
    }
    await this.publishInvitationChange(cuid, invitation.iuid, 'accepted');

    return {
      success: true,
      data: result,
      message: t('invitation.success.accepted'),
    };
  }

  /**
   * Invitations store the client's ObjectId, but callers receive the public cuid
   * from the route — resolve it before scoping the lookup.
   */
  private async findClientInvitation(
    iuid: string,
    cuid: string
  ): Promise<IInvitationDocument | null> {
    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client) return null;
    return this.invitationDAO.findByIuid(iuid, client.id);
  }

  async getInvitationByIuid(
    iuid: string,
    cuid: string
  ): Promise<ISuccessReturnData<IInvitationDocument | null>> {
    try {
      const invitation = await this.findClientInvitation(iuid, cuid);
      if (invitation) await this.exposeSupervisorUids([invitation]);
      return {
        success: true,
        data: invitation,
        message: invitation ? t('invitation.success.retrieved') : t('invitation.info.notFound'),
      };
    } catch (error) {
      this.log.error({ error }, 'Error getting invitation by iuid');
      throw error;
    }
  }

  async validateInvitationByToken(
    cuid: string,
    token: string
  ): Promise<
    ISuccessReturnData<{
      invitation: IInvitationDocument;
      isValid: boolean;
      client: any;
    }>
  > {
    const [client, invitation] = await Promise.all([
      this.clientDAO.findFirst({ cuid }),
      this.invitationDAO.findByToken(token),
    ]);
    if (!client) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }
    // A token used on another client's cuid reads as unknown, not as forbidden
    if (!invitation || invitation.clientId.toString() !== client.id.toString()) {
      throw new NotFoundError({ message: t('invitation.errors.notFound') });
    }

    const isValid = invitation.isValid();

    if (!isValid) {
      throw new BadRequestError({ message: t('invitation.errors.invalidOrExpired') });
    }

    const invite = invitation.toJSON();
    delete invite.invitedBy.profile;
    return {
      success: true,
      data: {
        invitation: invite as IInvitationDocument,
        isValid,
        client: {
          cuid: client.cuid,
          displayName: client.displayName,
          companyName: client.companyProfile?.legalEntityName || client.companyProfile?.tradingName,
        },
      },
      message: t('invitation.success.tokenValid'),
    };
  }

  async revokeInvitation(
    iuid: string,
    revokerUserId: string,
    cuid: string,
    reason?: string
  ): Promise<ISuccessReturnData<IInvitationDocument>> {
    const invitation = await this.findClientInvitation(iuid, cuid);
    if (!invitation) {
      throw new NotFoundError({ message: t('invitation.errors.notFound') });
    }

    if (!['pending', 'draft', 'sent'].includes(invitation.status)) {
      throw new BadRequestError({ message: t('invitation.errors.cannotRevoke') });
    }

    const revokedInvitation = await this.invitationDAO.revokeInvitation(
      iuid,
      invitation.clientId.toString(),
      revokerUserId,
      reason
    );

    // Emit invitation revoked event for seat tracking (only for employee roles)
    const client = await this.clientDAO.findFirst({ _id: new Types.ObjectId(invitation.clientId) });
    if (client) {
      this.emitterService.emit(EventTypes.INVITATION_REVOKED, {
        invitationId: invitation._id.toString(),
        inviteeEmail: invitation.inviteeEmail,
        clientId: invitation.clientId.toString(),
        role: invitation.role,
        cuid: client.cuid,
      });
    }

    return {
      success: true,
      data: revokedInvitation!,
      message: t('invitation.success.revoked'),
    };
  }

  async declineInvitation(
    cuid: string,
    data: {
      token: string;
      reason?: string;
    }
  ): Promise<ISuccessReturnData<IInvitationDocument>> {
    const client = await this.clientDAO.getClientByCuid(cuid);
    const invitation = client ? await this.invitationDAO.findByToken(data.token, client.id) : null;
    if (!invitation) {
      throw new NotFoundError({ message: t('invitation.errors.notFound') });
    }

    if (!['pending', 'sent'].includes(invitation.status)) {
      throw new BadRequestError({ message: t('invitation.errors.cannotDecline') });
    }

    const declinedInvitation = await this.invitationDAO.declineInvitation(
      invitation.iuid,
      invitation.clientId.toString(),
      data.reason
    );
    if (!declinedInvitation) {
      throw new BadRequestError({ message: t('invitation.errors.declineFailed') });
    }
    await this.publishInvitationChange(cuid, declinedInvitation.iuid, 'declined');
    return {
      success: true,
      data: declinedInvitation,
      message: t('invitation.success.declined'),
    };
  }

  async resendInvitation(
    data: IResendInvitationData,
    resenderUserId: string,
    cuid: string
  ): Promise<ISuccessReturnData<ISendInvitationResult>> {
    try {
      let invitation = await this.findClientInvitation(data.iuid, cuid);
      if (!invitation) {
        throw new NotFoundError({ message: t('invitation.errors.notFound') });
      }

      // Drafts are sent for the first time; pending/sent invitations get a reminder.
      // Revoked, declined, accepted and expired invitations are final.
      if (!RESENDABLE_INVITATION_STATUSES.includes(invitation.status)) {
        throw new BadRequestError({ message: t('invitation.errors.cannotResend') });
      }

      // If the invitation has lapsed but not been expired yet, extend it rather than blocking
      if (invitation.expiresAt <= new Date()) {
        const newExpiresAt = dayjs().add(1, 'day').toDate();
        await this.invitationDAO.update(
          { _id: invitation._id },
          { $set: { expiresAt: newExpiresAt } }
        );
        invitation.expiresAt = newExpiresAt;
      }

      const [client, resender] = await Promise.all([
        this.clientDAO.findFirst({ _id: new Types.ObjectId(invitation.clientId) }),
        this.userDAO.getUserById(resenderUserId, { populate: 'profile' }),
      ]);

      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      if (resender && resender.email.toLowerCase() === invitation.inviteeEmail.toLowerCase()) {
        throw new BadRequestError({
          message: t('invitation.errors.cannotInviteYourself'),
        });
      }

      const isDraftInvitation = invitation.status === 'draft';

      const emailData = {
        client: {
          cuid: client.cuid,
          id: client.id,
        },
        to: invitation.inviteeEmail,
        subject: isDraftInvitation
          ? t('email.invitation.subject', {
              companyName:
                client?.displayName || client?.companyProfile?.legalEntityName || 'Company',
            })
          : t('email.invitation.reminderSubject', {
              companyName:
                client?.displayName || client?.companyProfile?.legalEntityName || 'Company',
            }),
        emailType: isDraftInvitation ? MailType.INVITATION : MailType.INVITATION_REMINDER,
        data: {
          role: invitation.role,
          expiresAt: invitation.expiresAt,
          inviteeName: invitation.inviteeFullName,
          resenderName: resender?.profile?.fullname || 'Team Member',
          inviterName: resender?.profile?.fullname || resender?.email || 'Team Member',
          customMessage: data.customMessage || invitation.metadata?.inviteMessage || '',
          companyName: client?.displayName || client?.companyProfile?.legalEntityName || 'Company',
          invitationUrl: `${envVariables.FRONTEND.URL}/invite/${client?.cuid}/?token=${invitation.invitationToken}`,
        },
      };

      if (isDraftInvitation) {
        invitation = await this.invitationDAO.updateInvitationStatus(
          invitation._id.toString(),
          invitation.clientId.toString(),
          'pending'
        );
        if (!invitation) {
          throw new BadRequestError({ message: t('invitation.errors.reactivationFailed') });
        }
      } else {
        await this.invitationDAO.incrementReminderCount(
          invitation._id.toString(),
          invitation.clientId.toString()
        );
      }

      // A fresh attempt: drop any earlier delivery failure
      if (invitation.metadata?.emailFailedAt) {
        await this.invitationDAO.update(
          { _id: invitation._id },
          { $unset: { 'metadata.emailFailedAt': 1 } }
        );
      }

      const emailQueue = this.queueFactory.getQueue('emailQueue') as EmailQueue;
      emailQueue.addToEmailQueue(JOB_NAME.INVITATION_JOB, {
        ...emailData,
        invitationId: invitation._id.toString(),
      } as any);

      this.log.info(
        `Invitation ${isDraftInvitation ? 'activated and sent' : 'reminder sent'} for ${invitation.inviteeEmail}`
      );

      return {
        success: true,
        data: { invitation, emailData },
        message: isDraftInvitation
          ? t('invitation.success.sent', { email: invitation.inviteeEmail })
          : t('invitation.success.resent', { email: invitation.inviteeEmail }),
      };
    } catch (error) {
      this.log.error({ error }, 'Error resending invitation');
      throw error;
    }
  }

  async getInvitations(
    cxt: IRequestContext,
    query: IInvitationListQuery
  ): Promise<ISuccessReturnData<any>> {
    // Lookup client by cuid to get clientId for querying
    const client = await this.clientDAO.getClientByCuid(query.cuid);
    if (!client) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    // Add clientId to query for DAO
    const queryWithClientId = { ...query, clientId: client.id.toString() };
    const result = await this.invitationDAO.getInvitationsByClient(queryWithClientId);
    await this.exposeSupervisorUids(result.items);

    return {
      success: true,
      data: result,
      message: t('invitation.success.listed'),
    };
  }

  async getInvitationStats(
    clientId: string,
    _requestorUserId: string
  ): Promise<ISuccessReturnData<IInvitationStats>> {
    try {
      const stats = await this.invitationDAO.getInvitationStats(clientId);

      return {
        success: true,
        data: stats,
        message: t('invitation.success.statsRetrieved'),
      };
    } catch (error) {
      this.log.error({ error }, 'Error getting invitation stats');
      throw error;
    }
  }

  async expireInvitations(): Promise<ISuccessReturnData<{ expiredCount: number }>> {
    try {
      const expiredInvitations: IInvitationDocument[] = [];
      for await (const invitation of iterateInPages<IInvitationDocument>(
        this.invitationDAO,
        { status: { $in: ['pending', 'sent'] }, expiresAt: { $lte: new Date() } },
        { projection: 'inviteeEmail clientId role' },
        1000
      )) {
        expiredInvitations.push(invitation);
      }

      const expiredCount = await this.invitationDAO.expireInvitations();

      // One query for every client's cuid instead of one per invitation
      const clientIds = [...new Set(expiredInvitations.map((inv) => inv.clientId.toString()))];
      const cuidByClientId = new Map<string, string>();
      if (clientIds.length > 0) {
        for await (const client of iterateInPages(
          this.clientDAO,
          { _id: { $in: clientIds.map((id) => new Types.ObjectId(id)) } },
          { projection: 'cuid' },
          1000
        )) {
          cuidByClientId.set(client._id.toString(), client.cuid);
        }
      }

      // Emit events for each expired invitation (for seat tracking)
      for (const invitation of expiredInvitations) {
        try {
          const cuid = cuidByClientId.get(invitation.clientId.toString());
          if (cuid) {
            this.emitterService.emit(EventTypes.INVITATION_EXPIRED, {
              invitationId: invitation._id.toString(),
              inviteeEmail: invitation.inviteeEmail,
              clientId: invitation.clientId.toString(),
              role: invitation.role,
              cuid,
            });
          }
        } catch (eventError) {
          this.log.error({ error: eventError }, 'Error emitting invitation expired event');
          // Continue processing other invitations
        }
      }

      this.log.info(`Expired ${expiredCount} invitations`);
      return {
        success: true,
        data: { expiredCount },
        message: t('invitation.success.expired', { count: expiredCount }),
      };
    } catch (error) {
      this.log.error({ error }, 'Error expiring invitations');
      throw error;
    }
  }

  private async validateInviterPermissions(
    userId: string,
    cuid: string,
    inviteeRole?: string
  ): Promise<void> {
    if (inviteeRole && !ROLE_VALIDATION.INVITABLE_ROLES.includes(inviteeRole)) {
      throw new ForbiddenError({
        message: t('invitation.errors.roleNotInvitable', { role: inviteeRole }),
      });
    }

    const user = await this.userDAO.getUserById(userId);
    if (!user) {
      throw new UnauthorizedError({ message: t('common.errors.notFound', { resource: 'User' }) });
    }

    const clientConnection = user.cuids.find((c) => c.cuid === cuid && c.isConnected);
    if (!clientConnection) {
      throw new ForbiddenError({ message: t('auth.errors.noAccessToClient') });
    }

    const hasPermission = clientConnection.roles.some((role) =>
      ROLE_GROUPS.MANAGEMENT_ROLES.includes(role as any)
    );

    if (!hasPermission) {
      throw new ForbiddenError({
        message: t('invitation.errors.insufficientPermissions'),
      });
    }

    const inviterIsAdmin = clientConnection.roles.some(
      (role) => role === ROLES.ADMIN || role === ROLES.SUPER_ADMIN
    );
    if (inviteeRole === ROLES.ADMIN && !inviterIsAdmin) {
      throw new ForbiddenError({ message: t('invitation.errors.adminInviteRequiresAdmin') });
    }
  }

  getCsvTemplate(): string {
    return this.invitationCsvProcessor.generateTemplateCsv();
  }

  getCsvImportFields() {
    return getInvitationImportFieldsResponse();
  }

  // Drop anything the frontend sent that isn't a real import field
  private sanitizeColumnMapping(
    columnMapping?: Record<string, string>
  ): Record<string, string> | undefined {
    if (!columnMapping) return undefined;
    const entries = Object.entries(columnMapping).filter(([, key]) =>
      isKnownInvitationImportField(key)
    );
    return entries.length ? Object.fromEntries(entries) : undefined;
  }

  async validateInvitationCsv(
    cuid: string,
    csvFile: ExtractedMediaFile,
    currentUser: ICurrentUser,
    columnMapping?: Record<string, string>
  ): Promise<ISuccessReturnData> {
    try {
      if (!csvFile) {
        throw new BadRequestError({ message: t('invitation.errors.noCsvFileUploaded') });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        this.log.error(`Client with cuid ${cuid} not found`);
        this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
        throw new BadRequestError({ message: t('invitation.errors.clientNotFound') });
      }

      if (csvFile.fileSize > 10 * 1024 * 1024) {
        this.emitterService.emit(EventTypes.DELETE_LOCAL_ASSET, [csvFile.path]);
        throw new BadRequestError({ message: t('invitation.errors.fileTooLarge') });
      }

      const jobData = {
        userId: currentUser.sub,
        csvFilePath: csvFile.path,
        clientInfo: { cuid, clientDisplayName: client.displayName, id: client.id },
        columnMapping: this.sanitizeColumnMapping(columnMapping),
      };

      const invitationQueue = this.queueFactory.getQueue('invitationQueue') as InvitationQueue;
      const job = await invitationQueue.addCsvValidationJob(jobData);

      return {
        success: true,
        data: { processId: job.id },
        message: t('invitation.success.csvValidationStarted'),
      };
    } catch (error) {
      this.log.error({ error }, 'Error validating invitation CSV');
      throw error;
    }
  }

  async importInvitationsFromCsv(
    cxt: IRequestContext,
    csvFilePath: string,
    columnMapping?: Record<string, string>
  ): Promise<ISuccessReturnData> {
    const { cuid } = cxt.request.params;
    const userId = cxt.currentuser!.sub;

    try {
      if (!csvFilePath || !cuid) {
        throw new BadRequestError({ message: t('invitation.errors.noCsvFileUploaded') });
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        this.log.error(`Client with cuid ${cuid} not found`);
        throw new BadRequestError({ message: t('invitation.errors.clientNotFound') });
      }

      // No whole-file seat check here: tenant and vendor rows don't use seats, and the
      // worker trims extra employee rows individually and reports them as row errors.
      const jobData = {
        userId,
        csvFilePath,
        clientInfo: { cuid, clientDisplayName: client.displayName, id: client.id },
        columnMapping: this.sanitizeColumnMapping(columnMapping),
      };

      const invitationQueue = this.queueFactory.getQueue('invitationQueue') as InvitationQueue;
      const job = await invitationQueue.addCsvImportJob(jobData);

      return {
        success: true,
        data: { processId: job.id },
        message: t('invitation.success.csvImportStarted'),
      };
    } catch (error) {
      this.log.error({ error }, 'Error importing invitations from CSV');
      throw error;
    }
  }

  async processPendingInvitations(
    cuid: string,
    processorUserId: string,
    filters: {
      timeline?: string;
      role?: string;
      limit?: number;
      dryRun?: boolean;
    }
  ): Promise<ISuccessReturnData<any>> {
    try {
      // Lookup client by cuid to get clientId for querying
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      const query: IInvitationListQuery = {
        cuid,
        clientId: client.id.toString(),
        status: 'pending',
        limit: filters.limit || 50,
      };

      if (filters.role) {
        query.role = filters.role as any;
      }

      let timelineFilter: Date | undefined;
      if (filters.timeline) {
        const now = new Date();
        switch (filters.timeline) {
          case '24h':
            timelineFilter = new Date(now.getTime() - 24 * 60 * 60 * 1000);
            break;
          case '48h':
            timelineFilter = new Date(now.getTime() - 48 * 60 * 60 * 1000);
            break;
          case '72h':
            timelineFilter = new Date(now.getTime() - 72 * 60 * 60 * 1000);
            break;
          case '7d':
            timelineFilter = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
            break;
        }
      }

      const pendingInvitations = await this.invitationDAO.getInvitationsByClient(query);

      let invitationsToProcess = pendingInvitations.items;
      if (timelineFilter) {
        invitationsToProcess = invitationsToProcess.filter(
          (invitation) => new Date(invitation.createdAt) >= timelineFilter!
        );
      }

      if (filters.dryRun) {
        return {
          success: true,
          message: t('invitation.success.dryRunCompleted'),
          data: {
            totalFound: invitationsToProcess.length,
            invitations: invitationsToProcess.map((inv) => ({
              iuid: inv.iuid,
              inviteeEmail: inv.inviteeEmail,
              role: inv.role,
              createdAt: inv.createdAt,
              inviteeFullName: inv.inviteeFullName,
            })),
            filters: {
              timeline: filters.timeline,
              role: filters.role,
              limit: filters.limit,
            },
          },
        };
      }

      let processed = 0;
      let failed = 0;
      const errors: Array<{ iuid: string; email: string; error: string }> = [];

      this.log.info(
        `Processing ${invitationsToProcess.length} pending invitations for client ${cuid}`
      );

      for (const invitation of invitationsToProcess) {
        try {
          await this.resendInvitation(
            {
              iuid: invitation.iuid,
            },
            processorUserId,
            cuid
          );
          processed++;
        } catch (error: any) {
          failed++;
          errors.push({
            iuid: invitation.iuid,
            email: invitation.inviteeEmail,
            error: error.message || 'Unknown error',
          });
          this.log.error(
            { error },
            `Failed to process invitation ${invitation.iuid} for ${invitation.inviteeEmail}`
          );
        }
      }

      const message =
        processed > 0
          ? t('invitation.success.pendingProcessed', {
              processed,
              total: invitationsToProcess.length,
            })
          : t('invitation.info.noPendingFound');

      return {
        success: true,
        message,
        data: {
          processed,
          failed,
          skipped: 0,
          totalFound: invitationsToProcess.length,
          timeline: filters.timeline,
          role: filters.role,
          errors: errors.length > 0 ? errors : undefined,
        },
      };
    } catch (error) {
      this.log.error({ error }, 'Error processing pending invitations');
      throw error;
    }
  }

  /**
   * Status changes that happen outside the inviter's own request (email delivered or
   * failed, invitee accepted or declined) refresh any open invitations table.
   */
  private async publishInvitationChange(
    cuid: string | undefined,
    iuid: string,
    action: 'sent' | 'emailFailed' | 'accepted' | 'declined'
  ): Promise<void> {
    if (!cuid) return;
    try {
      await this.sseService.broadcastToClient(
        cuid,
        { resource: 'invitation', action, resourceUId: iuid },
        'resource-event',
        undefined,
        [...ROLE_GROUPS.MANAGEMENT_ROLES]
      );
    } catch (error) {
      this.log.warn({ error, cuid, iuid }, 'Failed to publish invitation change');
    }
  }

  private readonly onEmailSent = this.handleEmailSent.bind(this);
  private readonly onEmailFailed = this.handleEmailFailed.bind(this);

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.EMAIL_SENT, this.onEmailSent);
    this.emitterService.on(EventTypes.EMAIL_FAILED, this.onEmailFailed);
  }

  private async handleEmailSent(payload: EmailSentPayload): Promise<void> {
    if (
      payload.emailType === MailType.INVITATION ||
      payload.emailType === MailType.INVITATION_REMINDER
    ) {
      const invitationId = payload.jobData?.invitationId;
      const clientId = payload.jobData?.client?.id;

      if (invitationId && clientId) {
        try {
          // The email can finish after the invitation was revoked, accepted or declined;
          // only a still-pending invitation becomes 'sent'
          const updated = await this.invitationDAO.updateInvitationStatus(
            invitationId,
            clientId,
            'sent',
            ['pending']
          );
          if (updated) {
            this.log.info(`Updated invitation ${invitationId} status to 'sent'`);
            await this.publishInvitationChange(payload.jobData?.client?.cuid, updated.iuid, 'sent');
          } else {
            this.log.info(
              `Invitation ${invitationId} email sent, but it is no longer pending; status left as is`
            );
          }
        } catch (error) {
          this.log.error({ error }, `Failed to update invitation ${invitationId} status`);
        }
      }
    }
  }

  private async handleEmailFailed(payload: EmailFailedPayload): Promise<void> {
    if (
      payload.emailType !== MailType.INVITATION &&
      payload.emailType !== MailType.INVITATION_REMINDER
    ) {
      return;
    }
    const invitationId = payload.jobData?.invitationId;
    const clientId = payload.jobData?.client?.id;
    this.log.error(`Email failed for invitation ${invitationId}: ${payload.error.message}`);
    // Retries still to come; only a final failure is worth showing to the inviter
    if (!payload.final || !invitationId || !clientId) return;

    try {
      const updated = await this.invitationDAO.update(
        {
          _id: new Types.ObjectId(invitationId),
          clientId: new Types.ObjectId(clientId),
          status: 'pending',
        },
        { $set: { 'metadata.emailFailedAt': new Date() } }
      );
      if (updated) {
        await this.publishInvitationChange(
          payload.jobData?.client?.cuid,
          updated.iuid,
          'emailFailed'
        );
      }
    } catch (error) {
      this.log.error({ error }, `Failed to record email failure for invitation ${invitationId}`);
    }
  }

  /**
   * Migrate leases from invitation ID to user ID when tenant accepts invitation
   * @param invitationId - The invitation ObjectId that was used as temporary tenantId
   * @param userId - The new user ObjectId to replace the invitation ID
   * @param session - MongoDB session for transaction
   */
  private async migrateLeasesFromInvitationToUser(
    invitationId: any,
    userId: any,
    session: any
  ): Promise<void> {
    try {
      const updateResult = await this.leaseDAO.updateMany(
        {
          tenantId: invitationId,
          useInvitationIdAsTenantId: true,
        },
        {
          $set: {
            tenantId: userId,
            useInvitationIdAsTenantId: false,
          },
        },
        session
      );

      if (updateResult.modifiedCount === 0) {
        this.log.info(
          {
            invitationId: invitationId.toString(),
          },
          'No leases found to migrate from invitation'
        );
        return;
      }

      this.log.info(
        {
          count: updateResult.modifiedCount,
          invitationId: invitationId.toString(),
          userId: userId.toString(),
        },
        'Leases migrated successfully'
      );
    } catch (error) {
      this.log.error(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
          invitationId: invitationId.toString(),
          userId: userId.toString(),
        },
        'Error migrating leases from invitation to user'
      );
      // don't throw - let invitation acceptance succeed even if lease migration fails
    }
  }

  destroy(): void {
    this.emitterService.off(EventTypes.EMAIL_SENT, this.onEmailSent);
    this.emitterService.off(EventTypes.EMAIL_FAILED, this.onEmailFailed);
  }
}
