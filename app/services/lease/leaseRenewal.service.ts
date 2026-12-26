import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import sanitizeHtml from 'sanitize-html';
import { LeaseCache } from '@caching/index';
import { UserService } from '@services/index';
import { QueueFactory } from '@services/queue';
import { PropertyDAO } from '@dao/propertyDAO';
import { allowsAnnualRent } from '@utils/marketRules';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { FinancialCalculator } from '@utils/financial';
import { EventTypes } from '@interfaces/events.interface';
import { IUserRole } from '@shared/constants/roles.constants';
import { LEASING_CHECK_SELECT } from '@utils/propertyLeasing';
import { jurisdictionRulesConfig } from '@services/jurisdiction';
import { getUidsByUserId } from '@services/property/propertyHelpers';
import { InvalidRequestError, BadRequestError } from '@shared/customErrors';
import { IPropertyDocument, ICurrentUser, ICronJob } from '@interfaces/index';
import { InvitationDAO, ProfileDAO, ClientDAO, LeaseDAO, UserDAO } from '@dao/index';
import { EventEmitterService, NotificationService, InvitationService } from '@services/index';
import {
  IPromiseReturnedData,
  ISuccessReturnData,
  IRequestContext,
} from '@interfaces/utils.interface';
import {
  NotificationPriorityEnum,
  NotificationTypeEnum,
  RecipientTypeEnum,
} from '@interfaces/notification.interface';
import {
  ILeaseRequestData,
  ILeaseRenewalData,
  ILeaseDocument,
  ILeaseFormData,
  LeaseStatus,
  ILeaseFees,
} from '@interfaces/lease.interface';
import {
  convertUserRoleToEnum,
  preventTenantConflict,
  normalizeStateToCode,
  calcDaysRemaining,
  calcDaysElapsed,
  LEASE_CONSTANTS,
  iterateInPages,
  createLogger,
  MoneyUtils,
} from '@utils/index';

import {
  assertLeaseMeetsJurisdictionRules,
  assertAnnualRentAvailable,
  calculateRenewalMetadata,
  getLeasePropertyCurrency,
  applyRentFrequencyRules,
  validateAnnualLeaseTerm,
  assertPropertyLeasable,
  getLeaseMarketAddress,
  switchesToAnnualRent,
  resolveLeaseCurrency,
  createSystemContext,
  findActiveLeasePDF,
  queueLeasePdf,
} from './leaseHelpers';

/** The populated property's province; a lease's property address can also be a plain string. */
const leasePropertyState = (lease: ILeaseDocument): string | undefined => {
  const address = lease.propertyInfo?.address;
  return typeof address === 'object' ? address?.state : undefined;
};

interface IConstructor {
  notificationService: NotificationService;
  invitationService: InvitationService;
  emitterService: EventEmitterService;
  propertyUnitDAO: PropertyUnitDAO;
  invitationDAO: InvitationDAO;
  queueFactory: QueueFactory;
  userService: UserService;
  propertyDAO: PropertyDAO;
  leaseCache: LeaseCache;
  profileDAO: ProfileDAO;
  clientDAO: ClientDAO;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

export class LeaseRenewalService {
  private readonly log: Logger;
  private readonly userDAO: UserDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly clientDAO: ClientDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly leaseCache: LeaseCache;
  private readonly propertyDAO: PropertyDAO;
  private readonly userService: UserService;
  private readonly queueFactory: QueueFactory;
  private readonly invitationDAO: InvitationDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly emitterService: EventEmitterService;
  private readonly invitationService: InvitationService;
  private readonly notificationService: NotificationService;

  constructor({
    notificationService,
    invitationService,
    emitterService,
    invitationDAO,
    propertyUnitDAO,
    propertyDAO,
    profileDAO,
    clientDAO,
    userService,
    leaseDAO,
    userDAO,
    leaseCache,
    queueFactory,
  }: IConstructor) {
    this.userDAO = userDAO;
    this.leaseDAO = leaseDAO;
    this.clientDAO = clientDAO;
    this.profileDAO = profileDAO;
    this.leaseCache = leaseCache;
    this.propertyDAO = propertyDAO;
    this.userService = userService;
    this.queueFactory = queueFactory;
    this.invitationDAO = invitationDAO;
    this.emitterService = emitterService;
    this.propertyUnitDAO = propertyUnitDAO;
    this.log = createLogger('LeaseRenewalService');
    this.invitationService = invitationService;
    this.notificationService = notificationService;
  }

  /**
   * Get renewal form data for a lease
   * Returns pre-populated form data for creating a lease renewal
   */
  /**
   * Compute the rent-increase guideline for a lease's renewal, from the
   * property's jurisdiction and the renewal year. Amounts are returned in both
   * major units (to match the renewal form) and cents (for server-side
   * comparison). Returns null when the jurisdiction is unsupported, the
   * guideline year is unpublished, or rent is missing. Never throws — guideline
   * info is advisory and must not block a renewal.
   */
  private computeRenewalGuideline(lease: ILeaseDocument): {
    year: number;
    guidelinePercentage: number;
    currentRent: number;
    maxAllowedRent: number;
    currentRentCents: number;
    maxAllowedRentCents: number;
    source?: string;
    exemptionNote?: string;
    rentIncreaseForm: { code: string; name: string; url: string; description: string } | null;
  } | null {
    try {
      const code = normalizeStateToCode(leasePropertyState(lease));
      const currentRentCents = lease.fees?.rentAmount;
      if (!code || !currentRentCents) return null;

      const renewalYear = dayjs(lease.duration.endDate).add(1, 'day').year();
      const guideline = jurisdictionRulesConfig.getRentGuideline(code, renewalYear);
      if (!guideline) return null;

      const jurisdiction = jurisdictionRulesConfig.getJurisdiction(code);
      const maxAllowedRentCents = Math.round(currentRentCents * (1 + guideline.percentage / 100));
      const form = jurisdictionRulesConfig.getFormsByContext(code, 'rentIncrease')[0];

      return {
        year: renewalYear,
        guidelinePercentage: guideline.percentage,
        currentRent: FinancialCalculator.fromCents(currentRentCents),
        maxAllowedRent: FinancialCalculator.fromCents(maxAllowedRentCents),
        currentRentCents,
        maxAllowedRentCents,
        source: guideline.source,
        exemptionNote: jurisdiction?.rentIncreaseRules.notes,
        rentIncreaseForm: form
          ? { code: form.code, name: form.name, url: form.url, description: form.description }
          : null,
      };
    } catch (err) {
      this.log.warn('Failed to compute renewal rent guideline', { err });
      return null;
    }
  }

  async getRenewalFormData(cxt: IRequestContext, luid: string): Promise<ISuccessReturnData<any>> {
    try {
      const { cuid } = cxt.request.params;

      if (!cuid || !luid) {
        throw new BadRequestError({ message: t('common.errors.required', { field: 'Client ID' }) });
      }

      const lease = await this.leaseDAO.findFirst(
        { luid, cuid, deletedAt: null },
        { populate: ['propertyInfo', 'propertyUnitInfo', 'tenantInfo'] }
      );
      if (!lease) {
        throw new InvalidRequestError({
          message: t('common.errors.notFound', { resource: 'Lease' }),
        });
      }

      // Only allow for active or draft_renewal leases
      if (!['draft_renewal', 'active'].includes(lease.status)) {
        throw new InvalidRequestError({
          message: `Cannot generate renewal form data for ${lease.status} lease. Only active or draft_renewal leases are eligible.`,
        });
      }

      // Validate lease has required data for renewal
      if (!lease.duration?.endDate) {
        throw new InvalidRequestError({
          message: 'Lease is missing required duration information for renewal.',
        });
      }

      // Calculate renewal metadata to get form data
      const renewalFormData = calculateRenewalMetadata(lease, true)?.renewalFormData;
      if (!renewalFormData) {
        throw new InvalidRequestError({
          message:
            'Unable to calculate renewal form data. Please ensure the lease has valid dates.',
        });
      }

      // The form sends these public ids back with the renewal (same contract as lease edit)
      const uidsByUserId = await getUidsByUserId(this.userDAO, [
        lease.property.managedBy,
        lease.tenantId,
      ]);

      const guideline = this.computeRenewalGuideline(lease);

      return {
        success: true,
        message: t('common.success.retrieved', { resource: 'Renewal form data' }),
        data: {
          ...renewalFormData,
          property: {
            ...renewalFormData.property,
            managedBy: uidsByUserId.get(String(lease.property.managedBy)) ?? '',
            // Whether rent can be billed yearly in the property's market (MARKET_RULES)
            annualRentAllowed: allowsAnnualRent(
              await getLeaseMarketAddress(this.propertyDAO, lease)
            ),
          },
          tenantInfo: { uid: uidsByUserId.get(String(lease.tenantId)) ?? '' },
          ...(guideline && {
            rentGuideline: {
              year: guideline.year,
              guidelinePercentage: guideline.guidelinePercentage,
              maxAllowedRent: guideline.maxAllowedRent,
              currentRent: guideline.currentRent,
              source: guideline.source,
              exemptionNote: guideline.exemptionNote,
              rentIncreaseForm: guideline.rentIncreaseForm,
            },
          }),
        },
      };
    } catch (error: any) {
      this.log.error('Error getting renewal form data:', error);
      throw error;
    }
  }

  /**
   * Create a renewal lease from an existing lease
   * Creates a new lease with draft_renewal status that requires admin approval
   */
  async createDraftLeaseRenewal(
    cuid: string,
    luid: string,
    renewalData: ILeaseRenewalData,
    ctx: IRequestContext | null = null,
    validateLeaseDataFn?: (
      cuid: string,
      data: ILeaseRequestData,
      property: IPropertyDocument
    ) => Promise<{ hasErrors: boolean; errors: any }>
  ): IPromiseReturnedData<ILeaseDocument> {
    // For system calls, use a placeholder ObjectId that represents "system"
    const systemId = new Types.ObjectId('000000000000000000000000');
    const userId = ctx?.currentuser.sub.toString() || systemId;
    const userName = ctx?.currentuser?.fullname || 'System';
    const userRole = ctx ? convertUserRoleToEnum(ctx.currentuser!.client.role) : null;

    const isSystemCall = !ctx;

    // Sanitize legalTerms HTML/text content if provided
    if (renewalData.legalTerms) {
      renewalData.legalTerms = {
        text: renewalData.legalTerms.text ? sanitizeHtml(renewalData.legalTerms.text) : undefined,
        html: renewalData.legalTerms.html ? sanitizeHtml(renewalData.legalTerms.html) : undefined,
        url: renewalData.legalTerms.url,
      };
    }

    const existingLease = await this.leaseDAO.findFirst(
      { luid, cuid, deletedAt: null },
      {
        populate: ['tenantInfo', 'propertyInfo', 'propertyUnitInfo'],
      }
    );

    if (!existingLease) {
      throw new InvalidRequestError({
        message: t('common.errors.notFound', { resource: 'Lease' }),
      });
    }

    // Prevent conflict of interest: cannot renew a lease where you are the tenant
    if (!isSystemCall) {
      preventTenantConflict(ctx!.currentuser.sub, existingLease.tenantId as any);
    }

    if (!['active'].includes(existingLease.status)) {
      throw new BadRequestError({
        message: 'Only active or recently expired leases can be renewed',
      });
    }

    // A renewal is a new contract, so it needs the same ownership checks as lease creation. The
    // auto-renewal cron catches this per lease and notifies the property manager with the reason
    await this.assertRenewalPropertyLeasable(cuid, existingLease);

    if (!isSystemCall) {
      const renewalMeta = calculateRenewalMetadata(existingLease);
      if (!renewalMeta?.isEligible) {
        throw new BadRequestError({
          message:
            renewalMeta?.ineligibilityReason ??
            'This lease is not eligible for renewal at this time',
        });
      }
    }

    const session = await this.leaseDAO.startSession();
    const renewalLease = await this.leaseDAO.withTransaction(session, async (session) => {
      const existingRenewal = await this.leaseDAO.findFirst(
        {
          previousLeaseId: existingLease._id,
          cuid,
          deletedAt: null,
          status: {
            $in: [
              LeaseStatus.DRAFT_RENEWAL,
              LeaseStatus.PENDING_SIGNATURE,
              LeaseStatus.ACTIVE,
              LeaseStatus.READY_FOR_SIGNATURE,
            ],
          },
        },
        undefined,
        undefined,
        session
      );

      if (existingRenewal) {
        if (isSystemCall) {
          // for system calls (cron jobs), just return existing
          return { data: existingRenewal, success: true };
        }
        throw new BadRequestError({
          message: 'A renewal already exists for this lease',
        });
      }

      const renewalTermMonths =
        renewalData.renewalOptions?.renewalTermMonths ||
        existingLease.renewalOptions?.renewalTermMonths ||
        12;
      const defaultStartDate = dayjs(existingLease.duration.endDate).add(1, 'day').toDate();
      const defaultEndDate = dayjs(defaultStartDate).add(renewalTermMonths, 'month').toDate();

      // Validate renewal-specific data if provided by user
      if (renewalData && Object.keys(renewalData).length > 0 && validateLeaseDataFn) {
        // Only validate user-provided changes, not the entire renewal
        // Check duration dates are valid
        if (renewalData.duration) {
          const { startDate, endDate } = renewalData.duration;
          if (startDate && endDate) {
            if (new Date(startDate) >= new Date(endDate)) {
              throw new BadRequestError({
                message: 'Renewal start date must be before end date',
              });
            }
            // Renewal should start after original lease ends
            if (new Date(startDate) <= existingLease.duration.endDate) {
              throw new BadRequestError({
                message: 'Renewal start date must be after original lease end date',
              });
            }
          }
        }

        // Validate fee amounts if provided
        if (renewalData.fees) {
          if (renewalData.fees.rentAmount !== undefined && renewalData.fees.rentAmount < 0) {
            throw new BadRequestError({
              message: 'Monthly rent cannot be negative',
            });
          }
          if (
            renewalData.fees.securityDeposit !== undefined &&
            renewalData.fees.securityDeposit < 0
          ) {
            throw new BadRequestError({
              message: 'Security deposit cannot be negative',
            });
          }
        }
      }

      const cleanLease = existingLease.toObject();
      delete cleanLease._id;
      delete cleanLease.luid;
      delete cleanLease.leaseNumber;
      delete cleanLease.createdAt;
      delete cleanLease.updatedAt;
      delete cleanLease.__v;
      delete cleanLease.status;
      delete cleanLease.tenantInfo;
      delete cleanLease.propertyInfo;
      delete cleanLease.propertyUnitInfo;

      // Only cron-created renewals wait for approval, unless the lease opts into auto-approval
      const requiresApproval =
        isSystemCall && existingLease.renewalOptions?.autoApproveRenewal !== true;

      // Renewal money input is in major units (same as create/edit) — stored as cents
      const renewalFees = {
        ...cleanLease.fees,
        ...(renewalData.fees && MoneyUtils.parseMoneyInput(renewalData.fees)),
      };
      applyRentFrequencyRules(renewalFees);
      const switchesToAnnual = switchesToAnnualRent(
        renewalFees.paymentFrequency,
        existingLease.fees?.paymentFrequency
      );
      // Only when someone changes the money terms, so cron renewals of older leases still go through
      const checksMoneyTerms = !!(renewalData.fees || renewalData.petPolicy);
      // Looked up once, and only when a check below needs it
      const marketAddress =
        switchesToAnnual || checksMoneyTerms
          ? await getLeaseMarketAddress(this.propertyDAO, existingLease)
          : null;
      if (switchesToAnnual) {
        assertAnnualRentAvailable(
          renewalFees.paymentFrequency,
          marketAddress,
          existingLease.fees?.paymentFrequency
        );
      }
      if (checksMoneyTerms) {
        assertLeaseMeetsJurisdictionRules(marketAddress, {
          ...renewalFees,
          templateType: cleanLease.templateType,
          petDeposit:
            MoneyUtils.parsePetPolicyFees(renewalData.petPolicy)?.deposit ??
            existingLease.petPolicy?.deposit,
        });
      }
      // The renewal keeps its currency; a USD lease must stay paid outside the app
      const propertyCurrency = await getLeasePropertyCurrency(this.propertyDAO, existingLease);
      if (propertyCurrency) {
        renewalFees.currency = resolveLeaseCurrency(
          propertyCurrency,
          renewalFees.currency,
          renewalFees.acceptedPaymentMethod
        );
      }
      // Dates someone entered; the cron's default renewal dates are left as they are
      if (renewalData.duration) {
        validateAnnualLeaseTerm({
          paymentFrequency: renewalFees.paymentFrequency,
          type: cleanLease.type,
          startDate: renewalData.duration.startDate,
          endDate: renewalData.duration.endDate,
        });
      }

      const newLeaseData = {
        ...cleanLease,
        previousLeaseId: existingLease._id,
        status: LeaseStatus.DRAFT_RENEWAL,
        approvalStatus: requiresApproval ? 'pending' : 'approved',
        // Same property, unit and tenant as the lease; only the manager can be reassigned
        property: renewalData.property?.managedBy
          ? { ...cleanLease.property, managedBy: renewalData.property.managedBy }
          : cleanLease.property,
        duration: renewalData.duration || {
          startDate: defaultStartDate,
          endDate: defaultEndDate,
          moveInDate: defaultStartDate,
        },

        fees: renewalFees,

        renewalOptions: renewalData.renewalOptions || existingLease.renewalOptions,
        utilitiesIncluded: renewalData.utilitiesIncluded || existingLease.utilitiesIncluded,
        petPolicy: renewalData.petPolicy
          ? { ...cleanLease.petPolicy, ...MoneyUtils.parsePetPolicyFees(renewalData.petPolicy) }
          : existingLease.petPolicy,
        coTenants: renewalData.coTenants || existingLease.coTenants,
        legalTerms: renewalData.legalTerms || existingLease.legalTerms,

        internalNotes: renewalData.internalNotes
          ? [
              {
                note: renewalData.internalNotes,
                author: userName,
                authorId: userId,
                timestamp: new Date(),
              },
            ]
          : [],

        signatures: [],
        eSignature: undefined,
        signedDate: undefined,
        signingMethod: 'pending', // Renewal will determine signing method later
        leaseDocuments: [], // Renewal needs to regenerate documents

        createdBy: userId,
        lastModifiedBy: [
          {
            action: 'created',
            userId,
            name: userName,
            date: new Date(),
          },
        ],
        approvalDetails: [
          {
            action: 'created',
            timestamp: new Date(),
            actor: isSystemCall ? systemId : userId,
            notes: isSystemCall ? 'Auto-renewal created by system' : 'Manual renewal created',
          },
        ],
        pendingChanges: null,
        cuid,
      };

      // For system-generated renewals, automatically approve if configured
      const autoApprove = isSystemCall && existingLease.renewalOptions?.autoApproveRenewal === true;
      if (autoApprove) {
        newLeaseData.approvalStatus = 'approved';
        // No one reviews an auto-approved renewal, so it keeps the original lease's signing method
        newLeaseData.signingMethod = existingLease.signingMethod;
        newLeaseData.approvalDetails.push({
          action: 'approved',
          actor: systemId,
          timestamp: new Date(),
          notes: 'Auto-approved via renewalOptions.autoApproveRenewal=true',
        });
      }

      const result = await this.leaseDAO.insert(newLeaseData, session);
      return { data: result, success: !!result };
    });

    if (!renewalLease.data) {
      throw new Error('Failed to create renewal lease');
    }
    this.log.info(`Created renewal lease: ${renewalLease?.data?.luid} from lease: ${luid}`);

    this.emitterService.emit(EventTypes.LEASE_RENEWED, {
      originalLeaseId: existingLease.luid,
      renewalLeaseId: renewalLease?.data?.luid || '',
      status: 'draft_renewal',
      approvalStatus: renewalLease?.data?.approvalStatus || 'pending',
      startDate: renewalLease.data?.duration.startDate,
      endDate: renewalLease.data?.duration.endDate,
      rentAmount: renewalLease.data?.fees.rentAmount || 0,
      tenantId: existingLease.tenantId.toString(),
      propertyId: existingLease.property.id.toString(),
      propertyUnitId: existingLease.property.unitId?.toString(),
      cuid,
    });

    // Send in-app notification if manual renewal needs approval
    if (renewalLease.data.approvalStatus === 'pending') {
      try {
        if (isSystemCall) {
          // System renewal - notify the property manager/owner who created the original lease
          if (existingLease.createdBy) {
            await this.notificationService.createNotification(cuid, NotificationTypeEnum.LEASE, {
              type: NotificationTypeEnum.LEASE,
              cuid,
              recipient: existingLease.createdBy.toString(),
              recipientType: RecipientTypeEnum.INDIVIDUAL,
              priority: NotificationPriorityEnum.HIGH,
              title: 'Lease Renewal Pending Approval',
              message: `Auto-renewal created for lease ${existingLease.leaseNumber} and requires your approval`,
              metadata: {
                leaseId: renewalLease.data.luid,
                originalLeaseId: existingLease.luid,
                renewalStartDate: renewalLease.data.duration.startDate,
                renewalEndDate: renewalLease.data.duration.endDate,
                rentAmount: renewalLease.data.fees.rentAmount,
                isAutoRenewal: true,
                actionRequired: true,
                actionType: 'approve_renewal',
              },
            });
          }
        } else if (userRole === IUserRole.STAFF) {
          // Staff created renewal - find and notify their supervisor
          const supervisorId = await this.userService.getUserSupervisor(userId.toString(), cuid);

          if (supervisorId) {
            // Notify supervisor
            await this.notificationService.createNotification(cuid, NotificationTypeEnum.LEASE, {
              type: NotificationTypeEnum.LEASE,
              cuid,
              recipient: supervisorId,
              recipientType: RecipientTypeEnum.INDIVIDUAL,
              priority: NotificationPriorityEnum.HIGH,
              title: 'Lease Renewal Pending Approval',
              message: `${userName} created a renewal for lease ${existingLease.leaseNumber} that requires your approval`,
              metadata: {
                leaseId: renewalLease.data.luid,
                originalLeaseId: existingLease.luid,
                renewalStartDate: renewalLease.data.duration.startDate,
                renewalEndDate: renewalLease.data.duration.endDate,
                rentAmount: renewalLease.data.fees.rentAmount,
                createdBy: userId,
                createdByName: userName,
                actionRequired: true,
                actionType: 'approve_renewal',
              },
            });

            // Confirmation to staff
            await this.notificationService.createNotification(cuid, NotificationTypeEnum.LEASE, {
              type: NotificationTypeEnum.LEASE,
              cuid,
              recipient: userId,
              recipientType: RecipientTypeEnum.INDIVIDUAL,
              priority: NotificationPriorityEnum.LOW,
              title: 'Lease Renewal Submitted',
              message: `Your renewal for lease ${existingLease.leaseNumber} has been submitted for approval`,
              metadata: {
                leaseId: renewalLease.data.luid,
                originalLeaseId: existingLease.luid,
                submittedTo: supervisorId,
              },
            });
          } else {
            // No supervisor found - log warning
            this.log.warn('Staff member has no supervisor assigned for renewal approval', {
              userId,
              userName,
              leaseId: renewalLease.data.luid,
              cuid,
            });
          }
        }
        // Manager/Admin renewals don't need approval notifications (they can approve immediately)
      } catch (error) {
        this.log.error('Failed to send renewal notifications', { error, leaseId: luid });
        // Don't fail the renewal if notification fails
      }
    }

    // Advisory rent-guideline warning (never blocks the renewal). Based on the
    // original lease's current rent vs. the jurisdiction guideline.
    const warnings: Array<{ type: string; message: string; [key: string]: any }> = [];
    const guideline = this.computeRenewalGuideline(existingLease);
    const proposedRentCents = renewalLease.data?.fees?.rentAmount;
    if (guideline && proposedRentCents && proposedRentCents > guideline.maxAllowedRentCents) {
      warnings.push({
        type: 'rentGuidelineExceeded',
        message: t('lease.warnings.rentGuidelineExceeded', {
          guidelinePercentage: guideline.guidelinePercentage,
          jurisdiction: leasePropertyState(existingLease) ?? '',
          year: guideline.year,
          maxAllowedRent: guideline.maxAllowedRent,
        }),
        year: guideline.year,
        guidelinePercentage: guideline.guidelinePercentage,
        maxAllowedRent: guideline.maxAllowedRent,
      });
    }

    return {
      data: renewalLease.data,
      success: renewalLease.success,
      ...(warnings.length > 0 && { warnings }),
    };
  }

  /**
   * CRON JOB: Process automatic lease renewals
   * Creates draft renewal leases for eligible active leases
   * Runs daily at midnight UTC
   */
  async processAutoRenewals(): Promise<void> {
    this.log.info('Starting automatic lease renewal processing');

    try {
      const today = new Date();

      let checkedCount = 0;
      let createdCount = 0;
      let skippedCount = 0;
      let errorCount = 0;

      const eligibleLeases = iterateInPages(
        this.leaseDAO,
        {
          status: LeaseStatus.ACTIVE,
          'renewalOptions.autoRenew': true,
          'renewalOptions.daysBeforeExpiryToGenerateRenewal': { $exists: true },
          deletedAt: null,
        },
        { populate: ['tenantInfo', 'propertyInfo', 'propertyUnitInfo'] }
      );

      for await (const lease of eligibleLeases) {
        checkedCount++;
        try {
          // Calculate if it's time to create renewal
          const daysBeforeExpiry =
            lease.renewalOptions?.daysBeforeExpiryToGenerateRenewal ||
            LEASE_CONSTANTS.DEFAULT_RENEWAL_DAYS_BEFORE_EXPIRY;
          const daysUntilExpiry = calcDaysRemaining(lease.duration.endDate, today);

          // Check if we're in the creation window (within 1 day tolerance)
          if (daysUntilExpiry < daysBeforeExpiry - 1 || daysUntilExpiry > daysBeforeExpiry + 1) {
            skippedCount++;
            continue;
          }

          // Check if renewal already exists
          const existingRenewal = await this.leaseDAO.findFirst({
            previousLeaseId: lease._id,
            deletedAt: null,
          });

          if (existingRenewal) {
            this.log.info(
              `Skipping ${lease.luid} - renewal exists with status ${existingRenewal.status}`
            );
            skippedCount++;
            continue;
          }

          // Determine if auto-approve or needs admin review
          const autoApprove = lease.renewalOptions?.autoApproveRenewal === true;

          // Warn if conflicting settings detected
          if (
            lease.renewalOptions?.autoRenew &&
            lease.signingMethod === 'manual' &&
            lease.renewalOptions?.enableAutoSendForSignature
          ) {
            this.log.warn(
              `Lease ${lease.luid} has conflicting settings: autoRenew + manual signing + enableAutoSend. ` +
                "Auto-send will not work. Consider setting signingMethod to 'electronic'."
            );
          }

          this.log.info(
            `Creating ${autoApprove ? 'auto-approved' : 'draft'} renewal for ${lease.luid} (${daysUntilExpiry} days until expiry)`
          );

          // Create renewal using existing createDraftLeaseRenewal method
          const renewalResult = await this.createDraftLeaseRenewal(
            lease.cuid,
            lease.luid,
            {},
            null
          );

          if (renewalResult.success) {
            // Auto-approved renewals follow the manual approval path: ready for signature now,
            // PDF queued so the auto-send cron can send it once the document exists.
            // The approval itself was recorded in approvalDetails when the renewal was created.
            if (autoApprove && renewalResult.data.status === LeaseStatus.DRAFT_RENEWAL) {
              await this.leaseDAO.updateById(renewalResult.data._id.toString(), {
                status: LeaseStatus.READY_FOR_SIGNATURE,
              });
              await this.queueRenewalPdfGeneration(renewalResult.data, 'system');

              this.log.info(
                `Auto-approved renewal ${renewalResult.data.luid} - ready for signature`
              );
            }

            createdCount++;

            await this.notificationService.notifyLeaseLifecycleEvent({
              eventType: 'renewal_created',
              lease: {
                luid: renewalResult.data.luid,
                leaseNumber: renewalResult.data.leaseNumber,
                cuid: lease.cuid,
                tenantId: lease.tenantId.toString(),
                propertyAddress:
                  (typeof lease.property?.address === 'string'
                    ? lease.property?.address
                    : lease.property?.address?.fullAddress) || 'Property',
                endDate: renewalResult.data.duration.endDate,
                startDate: renewalResult.data.duration.startDate,
              },
              recipients: {
                tenant: true,
                propertyManager: lease.propertyInfo?.managedBy?.toString(),
                createdBy: lease.createdBy?.toString(),
              },
              metadata: {
                autoApproved: autoApprove,
                originalLeaseId: lease.luid,
                daysUntilExpiry,
              },
            });
          }
        } catch (error: any) {
          errorCount++;
          this.log.error(`Failed to create renewal for ${lease.luid}`, {
            error: error.message,
            stack: error.stack,
          });

          // Notify admin of failure
          const recipientIds = [];
          if (lease.propertyInfo?.managedBy)
            recipientIds.push(lease.propertyInfo.managedBy.toString());
          if (lease.createdBy) recipientIds.push(lease.createdBy.toString());

          if (recipientIds.length > 0) {
            await this.notificationService.notifySystemError({
              cuid: lease.cuid,
              recipientIds,
              errorType: 'auto_renewal_failed',
              resourceType: 'lease',
              resourceIdentifier: lease.leaseNumber,
              errorMessage: error.message,
              metadata: {
                leaseId: lease.luid,
                daysUntilExpiry: calcDaysRemaining(lease.duration.endDate),
              },
            });
          }
        }
      }

      this.log.info('Auto-renewal draft creation completed', {
        total: checkedCount,
        created: createdCount,
        skipped: skippedCount,
        errors: errorCount,
      });
    } catch (error: any) {
      this.log.error('Error in processAutoRenewals cron job', {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    }
  }

  /**
   * CRON JOB: Auto-send renewals that are ready_for_signature
   * Sends renewals for e-signature based on timing configuration
   * Runs daily at 9 AM UTC
   */
  async autoSendRenewalsForSignature(
    sendLeaseForSignatureFn: (ctx: IRequestContext) => Promise<any>
  ): Promise<void> {
    this.log.info('Starting auto-send renewals for signature');

    try {
      // Find renewals in ready_for_signature status that are approved
      const readyRenewals = iterateInPages(
        this.leaseDAO,
        {
          status: LeaseStatus.READY_FOR_SIGNATURE,
          approvalStatus: 'approved',
          previousLeaseId: { $exists: true },
          deletedAt: null,
        },
        {
          populate: ['previousLeaseId', 'tenantInfo', 'propertyInfo'],
          // eSignature.provider is select:false on the schema
          projection: '+eSignature.provider',
        }
      );

      let checkedCount = 0;
      let sentCount = 0;
      let skippedCount = 0;
      let errorCount = 0;

      for await (const renewal of readyRenewals) {
        checkedCount++;
        try {
          const originalLease = renewal.previousLeaseId as any;

          if (!originalLease) {
            this.log.error(`Original lease not found for renewal ${renewal.luid}`);
            errorCount++;
            continue;
          }

          // Validation 1: Check if auto-send is enabled
          const autoSendEnabled =
            renewal.renewalOptions?.enableAutoSendForSignature === true ||
            originalLease.renewalOptions?.enableAutoSendForSignature === true;

          if (!autoSendEnabled) {
            skippedCount++;
            continue;
          }

          // Validation 2: Check signing method is electronic
          if (renewal.signingMethod !== 'electronic') {
            // Manual signing is intentional - just skip without marking as failure
            this.log.info(
              `Skipping ${renewal.luid} - manual signing method (auto-send only works for electronic signatures)`
            );
            skippedCount++;
            continue;
          }

          // Validation 3: Check e-signature provider is configured
          if (!renewal.eSignature?.provider) {
            // This IS an error - electronic signing requires a provider
            this.log.warn(
              `Skipping ${renewal.luid} - no e-signature provider configured (signingMethod is electronic but provider is missing)`
            );
            await this.leaseDAO.updateById(renewal._id.toString(), {
              'autoSendInfo.failureReason': 'no_provider',
              'autoSendInfo.failedAt': new Date(),
            });
            errorCount++;
            continue;
          }

          // Validation 4: Check renewal eligibility using shared helper
          const renewalMeta = calculateRenewalMetadata(originalLease);
          if (!renewalMeta) {
            this.log.warn(
              `Skipping renewal ${renewal.luid} - original lease has invalid or missing end date`
            );
            errorCount++;
            continue;
          }

          // Validation 5: Check if original lease expired too long ago (grace period)
          const daysElapsed = calcDaysElapsed(originalLease.duration.endDate);
          if (daysElapsed > LEASE_CONSTANTS.GRACE_PERIOD_DAYS) {
            this.log.warn(
              `Skipping ${renewal.luid} - original lease expired ${daysElapsed} days ago (beyond grace period). ` +
                'Renewal may need manual review.'
            );
            await this.leaseDAO.updateById(renewal._id.toString(), {
              'autoSendInfo.failureReason': 'original_lease_expired',
              'autoSendInfo.failedAt': new Date(),
            });
            errorCount++;
            continue;
          }

          // Validation 6: Ensure a PDF exists before attempting to send for signature
          const leasePDF = findActiveLeasePDF(renewal);
          if (!leasePDF?.key) {
            this.log.warn(
              `Skipping renewal ${renewal.luid} - no active lease PDF found. Generate PDF first.`
            );
            skippedCount++;
            continue;
          }

          // Calculate when to send
          const daysBeforeSend =
            renewal.renewalOptions?.daysBeforeExpiryToAutoSendSignature ||
            originalLease.renewalOptions?.daysBeforeExpiryToAutoSendSignature ||
            LEASE_CONSTANTS.DEFAULT_SEND_FOR_SIGNATURE_DAYS;

          // Check if it's time to send using normalised daysUntilExpiry from shared helper
          if (renewalMeta.daysUntilExpiry <= daysBeforeSend) {
            this.log.info(
              `Auto-sending renewal ${renewal.luid} for signature (${renewalMeta.daysUntilExpiry} days until original lease expires)`
            );

            await sendLeaseForSignatureFn(createSystemContext(renewal.cuid, renewal.luid));

            sentCount++;
            this.log.info(`Successfully sent renewal ${renewal.luid} for signature`);
          } else {
            this.log.info(
              `Renewal ${renewal.luid} not yet due - ${renewalMeta.daysUntilExpiry} days remaining, sends at ${daysBeforeSend} days`
            );
            skippedCount++;
          }
        } catch (error: any) {
          errorCount++;
          this.log.error(`Failed to auto-send renewal ${renewal.luid}`, {
            error: error.message,
            stack: error.stack,
          });

          // Notify admin of failure
          const originalLease = renewal.previousLeaseId as any;
          const recipientIds = [];
          if (renewal.propertyInfo?.managedBy)
            recipientIds.push(renewal.propertyInfo.managedBy.toString());
          if (originalLease?.createdBy) recipientIds.push(originalLease.createdBy.toString());

          if (recipientIds.length > 0) {
            await this.notificationService.notifySystemError({
              cuid: renewal.cuid,
              recipientIds,
              errorType: 'auto_send_failed',
              resourceType: 'lease',
              resourceIdentifier: renewal.leaseNumber,
              errorMessage: error.message,
              metadata: {
                renewalId: renewal.luid,
              },
            });
          }
        }
      }

      this.log.info('Auto-send renewals completed', {
        total: checkedCount,
        sent: sentCount,
        skipped: skippedCount,
        errors: errorCount,
      });
    } catch (error: any) {
      this.log.error('Error in autoSendRenewalsForSignature cron job', {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    }
  }

  async approveRenewalForSignature(
    cuid: string,
    luid: string,
    currentuser: ICurrentUser,
    renewalData: Partial<ILeaseFormData> = {}
  ): Promise<ISuccessReturnData<ILeaseDocument>> {
    this.log.info(`Approving renewal ${luid} for signature`);

    const renewal = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!renewal) {
      throw new BadRequestError({ message: 'Renewal lease not found' });
    }
    if (renewal.status !== LeaseStatus.DRAFT_RENEWAL) {
      throw new BadRequestError({
        message: `Cannot approve renewal with status ${renewal.status}. Must be draft_renewal.`,
      });
    }
    // The draft may have been created before verification lapsed or an agreement expired
    await this.assertRenewalPropertyLeasable(cuid, renewal);

    const hasModifications = Object.keys(renewalData).length > 0;
    const updateData: any = {
      status: 'ready_for_signature',
      approvalStatus: 'approved',
      $push: {
        approvalDetails: {
          action: 'approved',
          timestamp: new Date(),
          actor: currentuser.sub,
          notes: hasModifications
            ? 'Approved for signature with modifications by admin/property manager'
            : 'Approved for signature by admin/property manager',
        },
        lastModifiedBy: {
          // lastModifiedBy has no 'approved' action; the approval itself is in approvalDetails
          action: 'updated',
          userId: currentuser.sub || 'system',
          name: currentuser.fullname || 'Admin',
          date: new Date(),
        },
      },
    };

    if (hasModifications) {
      if (renewalData.legalTerms) {
        renewalData.legalTerms = {
          text: renewalData.legalTerms.text ? sanitizeHtml(renewalData.legalTerms.text) : undefined,
          html: renewalData.legalTerms.html ? sanitizeHtml(renewalData.legalTerms.html) : undefined,
          url: renewalData.legalTerms.url,
        };
      }

      if (renewalData.duration) {
        const { startDate, endDate } = renewalData.duration;
        if (startDate && endDate) {
          if (new Date(startDate) >= new Date(endDate)) {
            throw new BadRequestError({ message: 'Renewal start date must be before end date' });
          }
          const originalLease = await this.leaseDAO.findFirst({ _id: renewal.previousLeaseId });
          if (originalLease && new Date(startDate) <= originalLease.duration.endDate) {
            throw new BadRequestError({
              message: 'Renewal start date must be after original lease end date',
            });
          }
        }
      }

      const requestedFrequency = (renewalData.fees as Partial<ILeaseFees> | undefined)
        ?.paymentFrequency;
      // Same market rule as the draft: yearly rent only where it's offered (MARKET_RULES)
      if (switchesToAnnualRent(requestedFrequency, renewal.fees?.paymentFrequency)) {
        assertAnnualRentAvailable(
          requestedFrequency,
          await getLeaseMarketAddress(this.propertyDAO, renewal),
          renewal.fees?.paymentFrequency
        );
      }
      if (renewalData.duration || requestedFrequency) {
        validateAnnualLeaseTerm({
          paymentFrequency: requestedFrequency ?? renewal.fees?.paymentFrequency,
          type: renewal.type,
          startDate: renewalData.duration?.startDate ?? renewal.duration?.startDate,
          endDate: renewalData.duration?.endDate ?? renewal.duration?.endDate,
        });
      }

      if (renewalData.fees?.rentAmount !== undefined && renewalData.fees.rentAmount < 0) {
        throw new BadRequestError({ message: 'Monthly rent cannot be negative' });
      }
      if (renewalData.fees?.securityDeposit !== undefined && renewalData.fees.securityDeposit < 0) {
        throw new BadRequestError({ message: 'Security deposit cannot be negative' });
      }

      // property, tenant and lease number never change on approval
      const { property, tenantInfo, leaseNumber, fees, petPolicy, ...allowedUpdates } = renewalData;
      Object.assign(updateData, allowedUpdates);

      // Money input is in major units; set per-field so a partial edit keeps the other fees
      if (fees) {
        const parsedFees = MoneyUtils.parseMoneyInput(fees);
        applyRentFrequencyRules(parsedFees, { fees: renewal.fees, status: renewal.status });
        if (parsedFees.acceptedPaymentMethod) {
          const propertyCurrency = await getLeasePropertyCurrency(this.propertyDAO, renewal);
          if (propertyCurrency) {
            // Check only: the renewal keeps its currency; this refuses switching USD to auto-debit
            resolveLeaseCurrency(
              propertyCurrency,
              renewal.fees?.currency,
              parsedFees.acceptedPaymentMethod
            );
          }
        }
        for (const [field, value] of Object.entries(parsedFees)) {
          updateData[`fees.${field}`] = value;
        }
      }
      if (petPolicy) {
        for (const [field, value] of Object.entries(MoneyUtils.parsePetPolicyFees(petPolicy))) {
          updateData[`petPolicy.${field}`] = value;
        }
      }

      this.log.info(`Applying renewal data updates to ${luid}`, {
        updatedFields: Object.keys(allowedUpdates),
      });
    }

    const updated = await this.leaseDAO.updateById(renewal._id.toString(), updateData);
    if (!updated) {
      throw new BadRequestError({ message: 'Failed to update renewal status' });
    }

    if (!renewal.previousLeaseId) {
      throw new Error('Previous lease ID is missing on renewal');
    }

    await this.queueRenewalPdfGeneration(updated, currentuser.sub || 'system');

    const originalLease = await this.leaseDAO.findById(renewal.previousLeaseId.toString());

    await this.notificationService.notifyLeaseLifecycleEvent({
      eventType: 'renewal_approved',
      lease: {
        luid: renewal.luid,
        leaseNumber: renewal.leaseNumber,
        cuid: renewal.cuid,
        tenantId: renewal.tenantId.toString(),
        propertyAddress:
          (typeof renewal.property?.address === 'string'
            ? renewal.property?.address
            : renewal.property?.address?.fullAddress) || 'Property',
        endDate: renewal.duration.endDate,
        startDate: renewal.duration.startDate,
      },
      recipients: {
        tenant: true,
        propertyManager: renewal.propertyInfo?.managedBy?.toString(),
        createdBy: originalLease?.createdBy?.toString(),
      },
      metadata: {
        approvedBy: currentuser.fullname || 'Admin',
        approvedAt: new Date().toISOString(),
        originalLeaseId: originalLease?.luid,
      },
    });

    this.log.info(`Renewal ${luid} approved for signature`);
    return { success: true, data: updated, message: 'Renewal approved for signature' };
  }

  /**
   * Renew a lease
   * Alias for createDraftLeaseRenewal for backward compatibility
   */
  async renewLease(
    cuid: string,
    luid: string,
    renewalData: ILeaseRenewalData,
    ctx: IRequestContext,
    validateLeaseDataFn?: (
      cuid: string,
      data: ILeaseRequestData,
      property: IPropertyDocument
    ) => Promise<{ hasErrors: boolean; errors: any }>
  ): IPromiseReturnedData<ILeaseDocument> {
    return await this.createDraftLeaseRenewal(cuid, luid, renewalData, ctx, validateLeaseDataFn);
  }

  /**
   * Renewals are created without documents; generate the agreement once approved so it can be
   * sent for signature (auto-send skips renewals that have no active PDF).
   */
  /** The lease's property must pass the full leasing ownership checks (see assertPropertyLeasable). */
  private async assertRenewalPropertyLeasable(cuid: string, lease: ILeaseDocument): Promise<void> {
    const propertyRef = lease.property.id as any;
    const property = await this.propertyDAO.findFirst(
      { _id: propertyRef?._id ?? propertyRef, cuid, deletedAt: null },
      { select: LEASING_CHECK_SELECT }
    );
    if (!property) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Property' }) });
    }
    assertPropertyLeasable(property);
  }

  private async queueRenewalPdfGeneration(renewal: ILeaseDocument, actorId: string): Promise<void> {
    try {
      await queueLeasePdf(this.queueFactory, renewal, actorId);
    } catch (error) {
      this.log.error('Failed to queue renewal PDF generation', {
        renewalId: renewal.luid,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  /**
   * Define cron jobs for lease renewal service
   */
  getCronJobs(sendLeaseForSignatureFn: (ctx: IRequestContext) => Promise<any>): ICronJob[] {
    return [
      {
        name: 'process-auto-renewals',
        schedule: '30 1 * * *', // Daily at 1:30 AM UTC
        handler: this.processAutoRenewals.bind(this),
        enabled: true,
        service: 'LeaseRenewalService',
        description:
          'Create draft renewal leases 30 days before expiry (or auto-approve if configured)',
        timeout: 600000,
      },
      {
        name: 'auto-send-renewals-for-signature',
        schedule: '0 2 * * *', // Daily at 2:00 AM UTC — emails arrive in morning
        handler: () => this.autoSendRenewalsForSignature(sendLeaseForSignatureFn),
        enabled: true,
        service: 'LeaseRenewalService',
        description: 'Auto-send approved renewals for e-signature based on configured timing',
        timeout: 600000,
      },
    ];
  }
}
