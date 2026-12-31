import dayjs from 'dayjs';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import type { PdfQueue } from '@queues/index';
import { envVariables } from '@shared/config';
import type { QueueFactory } from '@services/queue';
import { allowsAnnualRent } from '@utils/marketRules';
import { ICurrentUser } from '@interfaces/user.interface';
import { IClientDocument } from '@interfaces/client.interface';
import { jurisdictionRulesConfig } from '@services/jurisdiction';
import type { PdfJobData } from '@interfaces/pdfGenerator.interface';
import { RoleHelpers, IUserRole } from '@shared/constants/roles.constants';
import { storedCalendarDay, localCalendarDay } from '@utils/timezone.utils';
import { ISuccessReturnData, IRequestContext } from '@interfaces/utils.interface';
import { DEFAULT_LATE_FEE_GRACE_DAYS, FinancialCalculator } from '@utils/financial';
import { PaymentRecordStatus, IPaymentDocument } from '@interfaces/payments.interface';
import { PropertyUnitDAO, PropertyDAO, ProfileDAO, ClientDAO, LeaseDAO } from '@dao/index';
import {
  IPropertyUnitDocument,
  IPropertyDocument,
  IProfileWithUser,
  OwnershipType,
} from '@interfaces/index';
import {
  ValidationRequestError,
  InvalidRequestError,
  BadRequestError,
  ForbiddenError,
} from '@shared/customErrors';
import {
  PROPERTY_LEASING_BLOCK_MESSAGE_KEYS,
  getPropertyLeasingBlock,
  LeasingCheckFields,
} from '@utils/propertyLeasing';
import {
  buildAnnualRentLineItems,
  latestAnnualDueDate,
  annualRentDueDate,
  isAnnualLease,
} from '@services/payments/annualRent';
import {
  LeaseTerminationReasonCode,
  ILeaseESignatureStatusEnum,
  LeaseDocumentType,
  ILeaseSignature,
  ILeaseDocument,
  ILeaseFormData,
  IManualSigner,
  LeaseStatus,
  ILeaseFees,
  LeaseType,
} from '@interfaces/lease.interface';
import {
  SIGNATURE_INVALIDATING_LEASE_FIELDS,
  EDITABLE_FIELDS_BY_LEASE_STATUS,
  HIGH_IMPACT_LEASE_FIELDS,
  PROPERTY_APPROVAL_ROLES,
  convertUserRoleToEnum,
  createSafeMongoUpdate,
  determineTemplateType,
  PROPERTY_STAFF_ROLES,
  resolveProvinceCode,
  calcDaysRemaining,
  calcLeaseProgress,
  LEASE_CONSTANTS,
  calcDaysElapsed,
  MoneyUtils,
} from '@utils/index';

export const rejectRestrictedFields = (
  updateData: object,
  restrictedFields: string[],
  messageKey: string
): void => {
  const attemptedFields = Object.keys(updateData).filter((field) =>
    restrictedFields.includes(field)
  );
  if (attemptedFields.length > 0) {
    throw new ValidationRequestError({
      message: t(messageKey),
      errorInfo: {
        fields: attemptedFields.map((field) => t('lease.errors.fieldNotEditable', { field })),
      },
    });
  }
};

export const validateAllowedFields = (
  updateData: Partial<ILeaseFormData>,
  leaseStatus: LeaseStatus
): void => {
  const allowedFields = EDITABLE_FIELDS_BY_LEASE_STATUS[leaseStatus] || [];

  if (allowedFields.includes('*')) {
    return; // All fields allowed
  }

  const updateFields = Object.keys(updateData);
  const disallowedFields = updateFields.filter((field) => !allowedFields.includes(field));

  if (disallowedFields.length > 0) {
    throw new ValidationRequestError({
      message: `Cannot modify fields when lease status is '${leaseStatus}'`,
      errorInfo: {
        fields: disallowedFields.map(
          (f) => `Field '${f}' cannot be modified when lease status is '${leaseStatus}'`
        ),
      },
    });
  }
};

/**
 * Check if update contains high-impact fields requiring approval
 */
export const hasHighImpactChanges = (updateData: Partial<ILeaseFormData>): boolean => {
  return Object.keys(updateData).some((field) => HIGH_IMPACT_LEASE_FIELDS.includes(field));
};

/**
 * Check if update contains fields that invalidate signatures
 */
export const hasSignatureInvalidatingChanges = (updateData: Partial<ILeaseFormData>): boolean => {
  return Object.keys(updateData).some((field) =>
    SIGNATURE_INVALIDATING_LEASE_FIELDS.includes(field)
  );
};

/**
 * Enforce approval requirement for certain operations
 */
export const enforceLeaseApprovalRequirement = (lease: ILeaseDocument, operation: string): void => {
  if (lease.approvalStatus !== 'approved') {
    const statusMessage =
      lease.approvalStatus === 'pending'
        ? 'This lease is pending approval'
        : lease.approvalStatus === 'rejected'
          ? 'This lease has been rejected'
          : 'This lease is in draft status';

    throw new InvalidRequestError({
      message: `Cannot ${operation}. ${statusMessage}. Only approved leases can ${operation}.`,
    });
  }
};

/**
 * Validate lease is ready for manual activation
 */
export const validateLeaseReadyForActivation = (lease: ILeaseDocument): void => {
  const errors: Record<string, string[]> = {};

  // Check tenant exists
  if (!lease.tenantId) {
    errors.tenantId = ['Tenant is required to activate lease'];
  }

  // Check property exists
  if (!lease.property?.id) {
    errors.property = ['Property is required to activate lease'];
  }

  // Check dates
  if (!lease.duration?.startDate) {
    errors.startDate = ['Start date is required to activate lease'];
  }
  if (!lease.duration?.endDate) {
    errors.endDate = ['End date is required to activate lease'];
  }

  // Check rent amount
  if (!lease.fees?.rentAmount || lease.fees.rentAmount <= 0) {
    errors.rentAmount = ['Monthly rent amount is required and must be greater than 0'];
  }

  // Check lease type
  if (!lease.type) {
    errors.type = ['Lease type is required'];
  }

  if (Object.keys(errors).length > 0) {
    throw new ValidationRequestError({
      message: 'Lease is missing required information for activation',
      errorInfo: errors,
    });
  }
};

/**
 * Rules for how often rent is billed, applied to incoming fees (already in cents) on create,
 * update and renewal. `current` is the stored lease's fees on an update.
 * - Annual leases need annualRentAmount; rentAmount is set to annual / 12 so every monthly view
 *   (reports, dashboards, unit rent) keeps working.
 * - Annual leases only allow a fixed late fee (a percentage of a year's rent is out of scale).
 * - How often rent is billed can't change once the lease is active.
 * Throws a ValidationRequestError keyed by form field. Mutates `fees`.
 */
export const applyRentFrequencyRules = (
  fees: Partial<ILeaseFees>,
  current?: { fees?: Partial<ILeaseFees>; status?: LeaseStatus }
): void => {
  const frequency = fees.paymentFrequency ?? current?.fees?.paymentFrequency ?? 'monthly';
  const errors: Record<string, string[]> = {};

  if (
    current?.status === LeaseStatus.ACTIVE &&
    fees.paymentFrequency &&
    fees.paymentFrequency !== (current.fees?.paymentFrequency ?? 'monthly')
  ) {
    errors['fees.paymentFrequency'] = [t('lease.errors.rentFrequencyLocked')];
  }

  if (frequency !== 'annual') {
    // A monthly lease has no annual rent; forms may send 0, which must not be stored
    delete fees.annualRentAmount;
  } else {
    const annualRentAmount = fees.annualRentAmount ?? current?.fees?.annualRentAmount;
    if (!annualRentAmount || annualRentAmount <= 0) {
      errors['fees.annualRentAmount'] = [t('lease.errors.annualRentRequired')];
    } else {
      fees.rentAmount = FinancialCalculator.annualToMonthly(annualRentAmount);
    }

    const lateFeeType = fees.lateFeeType ?? current?.fees?.lateFeeType;
    if (lateFeeType === 'percentage') {
      errors['fees.lateFeeType'] = [t('lease.errors.annualLateFeeMustBeFixed')];
    }
  }

  if (Object.keys(errors).length > 0) {
    throw new ValidationRequestError({
      message: t('lease.errors.validationFailed'),
      errorInfo: errors,
    });
  }
};

/**
 * The address to check market rules against for an existing lease: the property's own address
 * record, which has a country field. The lease only keeps the address as text, which may not
 * name the country (e.g. "123 Victoria Island, Lagos"). Falls back to that text if the
 * property can't be found.
 */
export const getLeaseMarketAddress = async (
  propertyDAO: PropertyDAO,
  lease: Pick<ILeaseDocument, 'property' | 'cuid'>
): Promise<Parameters<typeof allowsAnnualRent>[0]> => {
  const propertyRef = (lease.property as any)?.id;
  // Already loaded (populated): use its address directly
  if (propertyRef?.address) return propertyRef.address;
  const propertyId = propertyRef?._id ?? propertyRef;
  if (propertyId && Types.ObjectId.isValid(String(propertyId))) {
    const property = await propertyDAO.findFirst(
      { _id: new Types.ObjectId(String(propertyId)), cuid: lease.cuid },
      { select: 'address' }
    );
    if (property?.address) return property.address as any;
  }
  return lease.property?.address as any;
};

/** The lease's property currency; looks the property up when the lease only holds its id. */
export const getLeasePropertyCurrency = async (
  propertyDAO: PropertyDAO,
  lease: Pick<ILeaseDocument, 'property' | 'cuid'>
): Promise<string | undefined> => {
  const propertyRef = (lease.property as any)?.id;
  if (propertyRef?.fees?.currency) return propertyRef.fees.currency;
  const propertyId = propertyRef?._id ?? propertyRef;
  if (!propertyId || !Types.ObjectId.isValid(String(propertyId))) return undefined;
  const property = await propertyDAO.findFirst(
    { _id: new Types.ObjectId(String(propertyId)), cuid: lease.cuid, deletedAt: null },
    { select: 'fees' }
  );
  return (property?.fees as any)?.currency;
};

/**
 * The currency a lease is billed in: its property's currency. A Nigerian (NGN) property may
 * bill in USD instead, but only when rent is paid outside the app (bank transfer, cash…),
 * because online payments there are naira only. Any other requested currency is ignored.
 */
export const resolveLeaseCurrency = (
  propertyCurrency: string,
  requestedCurrency: string | undefined,
  acceptedPaymentMethod: string | undefined
): string => {
  if (propertyCurrency !== 'NGN' || requestedCurrency?.toUpperCase() !== 'USD') {
    return propertyCurrency;
  }
  if (acceptedPaymentMethod && acceptedPaymentMethod !== 'auto-debit') return 'USD';
  throw new ValidationRequestError({
    message: t('lease.errors.validationFailed'),
    errorInfo: { 'fees.currency': [t('lease.errors.usdRequiresOfflinePayment')] },
  });
};

/**
 * Rent can only be switched to yearly where that's the norm (MARKET_RULES). Leases already
 * paid yearly keep working wherever they are.
 */
/** Whether an edit moves the rent to yearly; only then does its market need checking. */
export const switchesToAnnualRent = (
  paymentFrequency: string | undefined,
  previousFrequency?: string
): boolean => paymentFrequency === 'annual' && previousFrequency !== 'annual';

export const assertAnnualRentAvailable = (
  paymentFrequency: string | undefined,
  propertyAddress: Parameters<typeof allowsAnnualRent>[0],
  previousFrequency?: string
): void => {
  if (!switchesToAnnualRent(paymentFrequency, previousFrequency)) return;
  if (allowsAnnualRent(propertyAddress)) return;
  throw new ValidationRequestError({
    message: t('lease.errors.validationFailed'),
    errorInfo: { 'fees.paymentFrequency': [t('lease.errors.annualRentNotAvailable')] },
  });
};

type LeaseRuleAddress = Parameters<typeof resolveProvinceCode>[0];

/**
 * Province limits on late fees and deposits (jurisdiction-rules.config.json `leaseRules`).
 * Amounts are in cents. Commercial leases and provinces without rules are not checked.
 */
export const assertLeaseMeetsJurisdictionRules = (
  address: LeaseRuleAddress,
  lease: {
    templateType?: string;
    rentAmount?: number;
    securityDeposit?: number;
    lateFeeType?: string;
    lateFeeAmount?: number;
    lateFeePercentage?: number;
    petDeposit?: number;
    currency?: string;
  }
): void => {
  if (lease.templateType?.startsWith('commercial')) return;
  const provinceCode = resolveProvinceCode(address);
  const jurisdiction = provinceCode ? jurisdictionRulesConfig.getJurisdiction(provinceCode) : null;
  const rules = jurisdiction?.leaseRules;
  if (!jurisdiction || !rules) return;

  const province = jurisdiction.name;
  const rent = Number(lease.rentAmount) || 0;
  const formatMax = (cents: number) => FinancialCalculator.formatCurrency(cents, lease.currency);
  const errors: Record<string, string[]> = {};

  const lateFee =
    lease.lateFeeType === 'percentage'
      ? FinancialCalculator.lateFee(rent, 'percentage', Number(lease.lateFeePercentage) || 0)
      : Number(lease.lateFeeAmount) || 0;
  const maxLateFee = FinancialCalculator.toCents(rules.lateFeeMaxAmount);
  if (lateFee > maxLateFee) {
    errors['fees.lateFeeAmount'] = [
      maxLateFee === 0
        ? t('lease.errors.lateFeeNotAllowed', { province })
        : t('lease.errors.lateFeeOverMax', { province, max: formatMax(maxLateFee) }),
    ];
  }

  const maxDeposit = Math.round(rent * rules.securityDepositMaxMonths);
  if ((Number(lease.securityDeposit) || 0) > maxDeposit) {
    errors['fees.securityDeposit'] = [
      t('lease.errors.depositOverMax', { province, max: formatMax(maxDeposit) }),
    ];
  }

  const maxPetDeposit = Math.round(rent * rules.petDepositMaxMonths);
  if ((Number(lease.petDeposit) || 0) > maxPetDeposit) {
    errors['petPolicy.deposit'] = [
      maxPetDeposit === 0
        ? t('lease.errors.petDepositNotAllowed', { province })
        : t('lease.errors.depositOverMax', { province, max: formatMax(maxPetDeposit) }),
    ];
  }

  if (Object.keys(errors).length > 0) {
    throw new ValidationRequestError({
      message: t('lease.errors.validationFailed'),
      errorInfo: errors,
    });
  }
};

/** Province name and lease wording printed on the lease PDF. */
export const getLeaseJurisdictionTerms = (
  address: {
    state?: string | null;
    country?: string | null;
    city?: string | null;
    fullAddress?: string | null;
  },
  templateType?: string
): {
  jurisdiction: string;
  securityDepositLabel?: string;
  securityDepositClause?: string;
  paymentMethodNotice?: string;
} => {
  const provinceCode = resolveProvinceCode(address);
  const provinceName =
    (provinceCode && jurisdictionRulesConfig.getJurisdiction(provinceCode)?.name) ||
    address?.state ||
    address?.city;
  const jurisdiction =
    [provinceName, address?.country].filter(Boolean).join(', ') || 'State/Province';
  const rules =
    provinceCode && !templateType?.startsWith('commercial')
      ? jurisdictionRulesConfig.getLeaseRules(provinceCode)
      : null;
  return {
    jurisdiction,
    securityDepositLabel: rules?.securityDepositLabel,
    securityDepositClause: rules?.securityDepositClause,
    paymentMethodNotice: rules?.paymentMethodNotice,
  };
};

/**
 * A lease paid yearly is fixed-term and runs at least 12 months: it may end no earlier than the
 * day before its first anniversary (a Feb 29 start counts Feb 28 as the anniversary). The lease
 * form applies the same rule. Throws a ValidationRequestError keyed by form field.
 */
export const validateAnnualLeaseTerm = (lease: {
  paymentFrequency?: string;
  type?: string;
  startDate?: Date | string;
  endDate?: Date | string;
}): void => {
  if (lease.paymentFrequency !== 'annual') return;
  const errors: Record<string, string[]> = {};

  if (lease.type === LeaseType.MONTH_TO_MONTH) {
    errors.type = [t('lease.errors.annualRequiresFixedTerm')];
  }

  if (lease.startDate && lease.endDate) {
    const start = storedCalendarDay(lease.startDate);
    const year = start.getUTCFullYear() + 1;
    const month = start.getUTCMonth();
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const anniversary = Math.min(start.getUTCDate(), daysInMonth);
    const earliestEnd = new Date(Date.UTC(year, month, anniversary - 1));
    if (storedCalendarDay(lease.endDate) < earliestEnd) {
      errors['duration.endDate'] = [t('lease.errors.annualMinimumTerm')];
    }
  }

  if (Object.keys(errors).length > 0) {
    throw new ValidationRequestError({
      message: t('lease.errors.validationFailed'),
      errorInfo: errors,
    });
  }
};

/**
 * Validate lease termination date with comprehensive business rules.
 * Exemptions are keyed on the structured reasonCode, never the free-text reason.
 */
// Matches the lease model default; also the renewal window and the termination notice period
const DEFAULT_NOTICE_PERIOD_DAYS = 30;

export const validateLeaseTermination = (
  lease: ILeaseDocument,
  terminationDate: Date,
  reasonCode?: string,
  timeZone = 'UTC'
): { warnings: string[] } => {
  const errors: Record<string, string[]> = {};
  const warnings: string[] = [];
  // Every failing rule is reported, not just the last one
  const addTerminationDateError = (message: string) => {
    errors.terminationDate = [...(errors.terminationDate ?? []), message];
  };
  // Calendar days, all as UTC midnight: "today" is the account's, the rest are stored dates
  const today = localCalendarDay(new Date(), timeZone);
  const leaseStartDate = storedCalendarDay(lease.duration.startDate);
  const leaseEndDate = storedCalendarDay(lease.duration.endDate);
  const termDate = storedCalendarDay(terminationDate);

  // Rule 1: No past dates
  if (termDate < today) {
    addTerminationDateError(
      'Termination date cannot be in the past. Please select today or a future date.'
    );
  }

  // Rule 2: Must be within lease timeline
  if (termDate < leaseStartDate) {
    addTerminationDateError('Termination date cannot be before lease start date');
  }

  if (termDate > leaseEndDate) {
    addTerminationDateError(
      'Termination date cannot be after lease end date. The lease will expire naturally on that date.'
    );
  }

  // Rule 3: notice period, waived for every specific reason except 'other'
  const requiresNotice = !reasonCode || reasonCode === LeaseTerminationReasonCode.OTHER;
  const noticePeriodDays = lease.renewalOptions?.noticePeriodDays || DEFAULT_NOTICE_PERIOD_DAYS;

  if (requiresNotice) {
    const minimumTerminationDate = new Date(today);
    minimumTerminationDate.setUTCDate(today.getUTCDate() + noticePeriodDays);

    if (termDate < minimumTerminationDate) {
      addTerminationDateError(
        `Minimum ${noticePeriodDays}-day notice required for this termination reason. Earliest allowed date: ${minimumTerminationDate.toLocaleDateString(undefined, { timeZone: 'UTC' })}`
      );
    }
  }

  // Rule 4: Minimum active duration (30 days)
  const daysSinceStart = Math.floor(
    (termDate.getTime() - leaseStartDate.getTime()) / (1000 * 60 * 60 * 24)
  );

  if (daysSinceStart < 30 && reasonCode !== LeaseTerminationReasonCode.LEASE_VIOLATION) {
    addTerminationDateError(
      `Lease must be active for at least 30 days before termination (currently ${daysSinceStart} days). Exception: lease violations.`
    );
  }

  // Warning: Month-end alignment (not blocking)
  const lastDayOfMonth = new Date(
    Date.UTC(termDate.getUTCFullYear(), termDate.getUTCMonth() + 1, 0)
  ).getUTCDate();
  const isEndOfMonth = termDate.getUTCDate() === lastDayOfMonth;

  if (
    !isEndOfMonth &&
    reasonCode !== LeaseTerminationReasonCode.LEASE_VIOLATION &&
    reasonCode !== LeaseTerminationReasonCode.EMERGENCY
  ) {
    const suggestedDate = new Date(
      Date.UTC(termDate.getUTCFullYear(), termDate.getUTCMonth() + 1, 0)
    );
    warnings.push(
      `Termination mid-month may complicate rent prorating. Consider ${suggestedDate.toLocaleDateString(undefined, { timeZone: 'UTC' })} (end of month) for cleaner accounting.`
    );
  }

  if (Object.keys(errors).length > 0) {
    throw new ValidationRequestError({
      message: 'Invalid termination date',
      errorInfo: errors,
    });
  }

  return { warnings };
};

export const validateLeaseReadyForSignature = (lease: ILeaseDocument, timeZone = 'UTC'): void => {
  // Check lease status
  if (![LeaseStatus.READY_FOR_SIGNATURE].includes(lease.status)) {
    throw new ValidationRequestError({
      message: 'Lease must be in READY_FOR_SIGNATURE state to send for signature',
    });
  }

  // Check if already sent
  if (
    lease.eSignature?.status === ILeaseESignatureStatusEnum.SENT &&
    lease.eSignature?.envelopeId
  ) {
    throw new ValidationRequestError({
      message: 'Lease has already been sent for signatures',
    });
  }

  // Date guard 1: no backdated start dates — compared as calendar days in the account's zone
  const today = localCalendarDay(new Date(), timeZone);
  const startDate = storedCalendarDay(lease.duration.startDate);

  if (startDate < today) {
    throw new ValidationRequestError({
      message:
        'Lease start date cannot be in the past. Update the start date before sending for signature.',
    });
  }

  // Date guard 2: end date must leave a meaningful remaining term
  const endDate = storedCalendarDay(lease.duration.endDate);
  const remainingDays = Math.floor((endDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  if (remainingDays < LEASE_CONSTANTS.MINIMUM_ACTIVE_DURATION_DAYS) {
    throw new ValidationRequestError({
      message: `Lease end date leaves only ${remainingDays} day(s) remaining. At least ${LEASE_CONSTANTS.MINIMUM_ACTIVE_DURATION_DAYS} days are required from today.`,
    });
  }
};

export const validateResourceAvailable = (
  resource: IPropertyDocument | IPropertyUnitDocument,
  resourceType: 'property' | 'unit'
): void => {
  const statusValue =
    resourceType === 'property'
      ? (resource as IPropertyDocument).operationalStatus
      : (resource as IPropertyUnitDocument).status;
  if (statusValue !== 'available') {
    throw new BadRequestError({
      message: `Cannot send lease for signatures, as the selected ${resourceType} is not available.`,
    });
  }
};

export const validateUserRole = (
  user: any,
  allowedRoles: readonly string[],
  operation: string = 'perform this action'
): void => {
  const userRole = convertUserRoleToEnum(user.client.role);
  if (!allowedRoles.includes(userRole)) {
    throw new ForbiddenError({ message: `You are not authorized to ${operation}.` });
  }
};

/**
 * Handle update for DRAFT lease
 */
export const handleDraftUpdate = async (
  cxt: IRequestContext,
  lease: ILeaseDocument,
  updateData: Partial<ILeaseFormData>,
  currentUser: ICurrentUser,
  leaseDAO: LeaseDAO,
  profileDAO: ProfileDAO,
  leaseCache: any
): Promise<ISuccessReturnData<any>> => {
  validateAllowedFields(updateData, LeaseStatus.DRAFT);

  const userRole = convertUserRoleToEnum(currentUser.client.role);
  const isApprovalRole = PROPERTY_APPROVAL_ROLES.includes(userRole);
  const hasHighImpact = hasHighImpactChanges(updateData);

  let updatedLease: ILeaseDocument;
  let requiresApproval = false;

  if (isApprovalRole) {
    // Admin/Manager: Direct update without approval
    updatedLease = await applyDirectUpdate(lease, updateData, currentUser.sub, leaseDAO);
  } else {
    // Staff: Check if high-impact changes require approval
    if (hasHighImpact) {
      updatedLease = await storePendingChanges(
        lease,
        updateData,
        currentUser,
        leaseDAO,
        profileDAO
      );
      requiresApproval = true;
    } else {
      updatedLease = await applyDirectUpdate(lease, updateData, currentUser.sub, leaseDAO);
    }
  }

  const { cuid } = cxt.request.params;
  await leaseCache.invalidateLease(cuid, lease.luid);

  return {
    success: true,
    message: requiresApproval
      ? t('lease.updateSubmittedForApproval')
      : t('common.success.updated', { resource: 'Lease' }),
    data: {
      lease: updatedLease,
      requiresApproval,
      ...(requiresApproval && { pendingChanges: updatedLease.pendingChanges }),
    },
  };
};

/**
 * Handle update for PENDING_SIGNATURE lease
 */
export const handlePendingSignatureUpdate = async (
  cxt: IRequestContext,
  lease: ILeaseDocument,
  updateData: Partial<ILeaseFormData>,
  currentUser: ICurrentUser,
  isApprovalRole: boolean,
  leaseDAO: LeaseDAO,
  leaseCache: any
): Promise<ISuccessReturnData<any>> => {
  if (!isApprovalRole) {
    throw new BadRequestError({
      message: 'Only administrators can modify leases pending signature',
    });
  }

  const hasSignatureInvalidating = hasSignatureInvalidatingChanges(updateData);
  if (hasSignatureInvalidating) {
    throw new BadRequestError({
      message: 'Cannot modify lease fields that invalidate signatures while pending signature',
    });
  }

  const updatedLease = await applyDirectUpdate(lease, updateData, currentUser.sub, leaseDAO);

  const { cuid } = cxt.request.params;
  await leaseCache.invalidateLease(cuid, lease.luid);

  return {
    success: true,
    message: t('common.success.updated', { resource: 'Lease' }),
    data: { lease: updatedLease },
  };
};

/**
 * Handle update for ACTIVE lease
 */
export const handleActiveUpdate = async (
  cxt: IRequestContext,
  lease: ILeaseDocument,
  updateData: Partial<ILeaseFormData>,
  currentUser: ICurrentUser,
  isApprovalRole: boolean,
  leaseDAO: LeaseDAO,
  profileDAO: ProfileDAO,
  leaseCache: any
): Promise<ISuccessReturnData<any>> => {
  // Enforce field-level restrictions for active leases.
  // Approval roles (super-admin, admin) bypass the allowlist so they can
  // make emergency corrections; all other roles are restricted.
  if (!isApprovalRole) {
    validateAllowedFields(updateData, LeaseStatus.ACTIVE);
  }

  const hasHighImpact = hasHighImpactChanges(updateData);
  let updatedLease: ILeaseDocument;
  let requiresApproval = false;

  if (isApprovalRole) {
    if (lease.pendingChanges && lease.pendingChanges.updatedBy !== currentUser.sub) {
      updatedLease = await applyDirectUpdateWithOverride(
        lease,
        updateData,
        currentUser.sub,
        leaseDAO
      );
    } else {
      updatedLease = await applyDirectUpdate(lease, updateData, currentUser.sub, leaseDAO);
    }
  } else {
    if (lease.pendingChanges && lease.pendingChanges.updatedBy !== currentUser.sub) {
      throw new BadRequestError({
        message: 'Another staff member has pending changes for this lease',
      });
    }

    if (hasHighImpact) {
      updatedLease = await storePendingChanges(
        lease,
        updateData,
        currentUser,
        leaseDAO,
        profileDAO
      );
      requiresApproval = true;
    } else {
      updatedLease = await applyDirectUpdate(lease, updateData, currentUser.sub, leaseDAO);
    }
  }

  const { cuid } = cxt.request.params;
  await leaseCache.invalidateLease(cuid, lease.luid);

  return {
    success: true,
    message: requiresApproval
      ? t('lease.updateSubmittedForApproval')
      : t('common.success.updated', { resource: 'Lease' }),
    data: {
      lease: updatedLease,
      requiresApproval,
      ...(requiresApproval && { pendingChanges: updatedLease.pendingChanges }),
    },
  };
};

/**
 * Handle update for closed status leases (TERMINATED, CANCELLED, EXPIRED)
 */
export const handleClosedStatusUpdate = async (
  cxt: IRequestContext,
  lease: ILeaseDocument,
  updateData: Partial<ILeaseFormData>,
  currentUser: ICurrentUser,
  _isApprovalRole: boolean,
  leaseDAO: LeaseDAO,
  leaseCache: any
): Promise<ISuccessReturnData<any>> => {
  const userRole = convertUserRoleToEnum(currentUser.client.role);
  const isSuperAdmin = userRole === IUserRole.SUPER_ADMIN || userRole === IUserRole.ROOT_ADMIN;

  if (!isSuperAdmin) {
    throw new BadRequestError({
      message: `Cannot update ${lease.status} lease. Only super administrators can modify closed leases.`,
    });
  }

  validateAllowedFields(updateData, lease.status as LeaseStatus);

  const updatedLease = await applyDirectUpdate(lease, updateData, currentUser.sub, leaseDAO);

  const { cuid } = cxt.request.params;
  await leaseCache.invalidateLease(cuid, lease.luid);

  return {
    success: true,
    message: t('common.success.updated', { resource: 'Lease' }),
    data: { lease: updatedLease },
  };
};

/**
 * Apply direct update to lease without approval workflow
 */
export const applyDirectUpdate = async (
  lease: ILeaseDocument,
  updateData: Partial<ILeaseFormData>,
  userId: string,
  leaseDAO: LeaseDAO
): Promise<ILeaseDocument> => {
  // Sanitize empty strings and null values for nested ObjectId fields
  const sanitizedData = sanitizeUpdateData(updateData);

  // Use safe mongo update to prevent nested object overwrites
  const safeUpdateData = createSafeMongoUpdate(sanitizedData);

  const modificationEvent = {
    type: 'modified',
    date: new Date(),
    performedBy: userId,
    changes: Object.keys(sanitizedData),
  };

  const updated = await leaseDAO.update(
    { _id: new Types.ObjectId(lease._id) },
    {
      $set: {
        ...safeUpdateData,
        updatedAt: new Date(),
        updatedBy: userId,
      },
      $push: { modifications: modificationEvent },
    },
    { new: true }
  );

  if (!updated) {
    throw new BadRequestError({ message: 'Failed to update lease' });
  }

  return updated;
};

/**
 * Apply direct update with override of pending changes
 */
export const applyDirectUpdateWithOverride = async (
  lease: ILeaseDocument,
  updateData: Partial<ILeaseFormData>,
  userId: string,
  leaseDAO: LeaseDAO
): Promise<ILeaseDocument> => {
  const sanitizedData = sanitizeUpdateData(updateData);
  const safeUpdateData = createSafeMongoUpdate(sanitizedData);

  const modificationEvent = {
    type: 'modified',
    date: new Date(),
    performedBy: userId,
    changes: Object.keys(sanitizedData),
  };

  const updated = await leaseDAO.update(
    { _id: lease._id },
    {
      $set: {
        ...safeUpdateData,
        updatedAt: new Date(),
        updatedBy: userId,
      },
      $push: { modifications: modificationEvent },
    },
    { new: true }
  );

  if (!updated) {
    throw new BadRequestError({ message: 'Failed to update lease' });
  }

  return updated;
};

/**
 * Store pending changes for approval workflow
 */
export const storePendingChanges = async (
  lease: ILeaseDocument,
  updateData: Partial<ILeaseFormData>,
  currentUser: ICurrentUser,
  leaseDAO: LeaseDAO,
  profileDAO: ProfileDAO
): Promise<ILeaseDocument> => {
  const profileData = await profileDAO.findFirst(
    { user: currentUser.sub },
    { select: 'personalInfo.firstName personalInfo.lastName' }
  );

  const displayName = profileData
    ? `${profileData.personalInfo?.firstName} ${profileData.personalInfo?.lastName}`.trim()
    : 'Unknown User';

  const pendingChanges = {
    ...updateData,
    updatedBy: currentUser.sub,
    updatedAt: new Date(),
    displayName,
  };

  const updated = await leaseDAO.update(
    { _id: lease._id },
    {
      $set: {
        pendingChanges,
        updatedAt: new Date(),
        updatedBy: currentUser.sub,
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new BadRequestError({ message: 'Failed to store pending changes' });
  }

  return updated;
};

/**
 * Filter lease data based on user role
 */
export const filterLeaseByRole = (
  lease: ILeaseDocument,
  userId: string,
  role: IUserRole
): Partial<ILeaseDocument> => {
  const baseLease: any = {
    _id: lease._id,
    leaseNumber: lease.leaseNumber,
    status: lease.status,
    type: lease.type,
    duration: lease.duration,
    fees: lease.fees,
    luid: lease.luid,
    property: lease.property,
    signingMethod: lease.signingMethod,
    signedDate: lease.signedDate,
    renewalOptions: lease.renewalOptions,
    petPolicy: lease.petPolicy,
    coTenants: lease.coTenants,
    utilitiesIncluded: lease.utilitiesIncluded,
    legalTerms: lease.legalTerms,
    // Tenants see their own requests; managers review them from the lease page. Mongoose
    // returns an empty subdocument when there is no request, so send only real ones.
    vacateRequest: lease.vacateRequest?.status ? lease.vacateRequest : undefined,
    renewalRequest: lease.renewalRequest?.status ? lease.renewalRequest : undefined,
    createdAt: lease.createdAt,
    updatedAt: lease.updatedAt,
  };

  if (role === IUserRole.TENANT) {
    return baseLease;
  }

  if (RoleHelpers.isEmployeeRole(role)) {
    return {
      ...baseLease,
      internalNotes: lease.internalNotes,
      approvalStatus: lease.approvalStatus,
      approvalDetails: lease.approvalDetails,
      pendingChanges: lease.pendingChanges,
      terminationReason: lease.terminationReason,
      createdBy: lease.createdBy,
      lastModifiedBy: lease.lastModifiedBy,
      eSignature: lease.eSignature,
      signatures: lease.signatures,
    };
  }

  return baseLease;
};

/**
 * Sanitize update data by converting empty strings to undefined for optional ObjectId fields
 */
export const sanitizeUpdateData = (
  updateData: Partial<ILeaseFormData>
): Partial<ILeaseFormData> => {
  const sanitized = { ...updateData };

  // Handle property.unitId - convert empty string to undefined to explicitly unset it.
  // Copies property so the caller's object isn't changed; callers apply createSafeMongoUpdate.
  if (sanitized.property?.unitId === '' || sanitized.property?.unitId === null) {
    sanitized.property = { ...sanitized.property, unitId: undefined };
  }

  return sanitized;
};

/**
 * Generate a summary of changes made to a lease
 */
export const generateChangesSummary = (updatedFields: string[]): string => {
  if (updatedFields.length === 0) return 'No changes';

  const fieldNames = updatedFields.map((field) => {
    return field
      .replace(/([A-Z])/g, ' $1')
      .replace(/^./, (str) => str.toUpperCase())
      .replace(/\./g, ' > ');
  });

  if (fieldNames.length === 1) {
    return `Modified ${fieldNames[0]}`;
  } else if (fieldNames.length === 2) {
    return `Modified ${fieldNames[0]} and ${fieldNames[1]}`;
  } else {
    const lastField = fieldNames.pop();
    return `Modified ${fieldNames.join(', ')}, and ${lastField}`;
  }
};

/**
 * Generate preview of pending changes for a lease
 */
export const generatePendingChangesPreview = (
  lease: ILeaseDocument,
  currentUser: ICurrentUser
): any => {
  if (!lease.pendingChanges || !shouldShowPendingChanges(currentUser, lease)) {
    return undefined;
  }

  const pendingChanges = lease.pendingChanges as any;
  const { updatedBy, updatedAt, displayName, ...changes } = pendingChanges;

  const formattedChanges = { ...changes };
  if (formattedChanges.fees) {
    formattedChanges.fees = MoneyUtils.formatMoneyDisplay(formattedChanges.fees);
  }
  if (formattedChanges.petPolicy) {
    formattedChanges.petPolicy = MoneyUtils.formatPetPolicyFees(formattedChanges.petPolicy);
  }

  const updatedFields = Object.keys(changes);
  const summary = generateChangesSummary(updatedFields);

  return {
    updatedFields,
    updatedAt,
    updatedBy,
    displayName,
    summary,
    changes: formattedChanges,
  };
};

/**
 * Determine if pending changes should be shown to the current user
 */
export const shouldShowPendingChanges = (
  currentUser: ICurrentUser,
  lease: ILeaseDocument
): boolean => {
  if (!lease.pendingChanges) {
    return false;
  }

  const userRole = currentUser.client.role;

  if (PROPERTY_APPROVAL_ROLES.includes(convertUserRoleToEnum(userRole))) {
    return true;
  }

  if (PROPERTY_STAFF_ROLES.includes(convertUserRoleToEnum(userRole))) {
    const pendingChanges = lease.pendingChanges as any;
    return pendingChanges.updatedBy?.toString() === currentUser.sub;
  }

  return false;
};

/**
 * Fetch property manager with populated user and validate email exists
 */
export const fetchPropertyManagerWithUser = async (
  profileDAO: ProfileDAO,
  managedById: Types.ObjectId | string
): Promise<IProfileWithUser> => {
  const propertyManager = await profileDAO.findFirst(
    { user: new Types.ObjectId(managedById) },
    { populate: 'user' }
  );

  if (!propertyManager || !propertyManager.user) {
    throw new BadRequestError({ message: 'Property manager information not found' });
  }

  const pmUser = typeof propertyManager.user === 'object' ? propertyManager.user : null;
  if (!pmUser || !(pmUser as any)?.email) {
    throw new BadRequestError({ message: 'Property manager email not found' });
  }

  return propertyManager as unknown as IProfileWithUser;
};

/**
 * Fetch tenant with populated user and validate email exists
 */
export const fetchTenantWithUser = async (
  profileDAO: ProfileDAO,
  tenantId: Types.ObjectId | string
): Promise<IProfileWithUser> => {
  const tenant = await profileDAO.findFirst(
    { user: new Types.ObjectId(tenantId) },
    { populate: 'user' }
  );

  if (!tenant || !tenant.user) {
    throw new BadRequestError({ message: 'Tenant information not found' });
  }

  const tenantUser = typeof tenant.user === 'object' ? tenant.user : null;
  if (!tenantUser || !(tenantUser as any).email) {
    throw new BadRequestError({ message: 'Tenant email not found' });
  }

  return tenant as unknown as IProfileWithUser;
};

/**
 * Fetch and validate property unit exists
 */
export const fetchPropertyUnit = async (
  propertyUnitDAO: PropertyUnitDAO,
  unitId: string,
  propertyId?: Types.ObjectId,
  cuid?: string
): Promise<IPropertyUnitDocument> => {
  const query: any = { _id: unitId };
  if (propertyId) query.propertyId = propertyId;
  if (cuid) query.cuid = cuid;

  const unit = await propertyUnitDAO.findFirst(query);

  if (!unit) {
    throw new BadRequestError({
      message: 'Property unit not found, unable to proceed with sending lease for signature.',
    });
  }

  return unit;
};

/**
 * Fetch lease by LUID and CUID with optional population
 */
export const fetchLeaseByLuid = async (
  leaseDAO: LeaseDAO,
  luid: string,
  cuid: string,
  options?: { populate?: string[] }
): Promise<ILeaseDocument> => {
  const lease = await leaseDAO.findFirst({ luid, cuid, deletedAt: null }, options);

  if (!lease) {
    throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
  }

  return lease;
};

/**
 * Calculate financial summary for a lease
 */
export const calculateFinancialSummary = (
  lease: ILeaseDocument,
  payments: IPaymentDocument[] = []
): any => {
  const { baseRent, managementFee, petMonthlyFee, petDeposit, securityDeposit, totalMonthlyRent } =
    FinancialCalculator.leaseMonthlyFees(lease);
  const currency = lease.fees.currency || 'USD';
  const startDate = new Date(lease.duration.startDate);

  // Pro-rate only the base rent; pet fee and management fee are added as flat/separate items below.
  const proRated = FinancialCalculator.proRateFirstMonth(baseRent, startDate);
  const proRatedManagementFee =
    managementFee > 0 ? FinancialCalculator.proRateFirstMonth(managementFee, startDate).amount : 0;

  // First payment = pro-rated base rent + pro-rated management fee (if opted in)
  //               + pet monthly fee (flat, first month)
  // Deposits (security + pet) are invoiced separately for independent refund handling
  // Annual leases: the first payment is the whole first lease-year, as it is billed
  const annual = isAnnualLease(lease);
  const firstPaymentCents = annual
    ? buildAnnualRentLineItems(lease, 0).reduce((sum, item) => sum + item.amountInCents, 0)
    : proRated.amount + proRatedManagementFee + petMonthlyFee;
  const depositTotal = securityDeposit + petDeposit;
  const annualRentAmount = annual ? lease.fees.annualRentAmount || 0 : undefined;

  const endDate = new Date(lease.duration.endDate);
  const lastMonthProRated = FinancialCalculator.proRateLastMonth(baseRent, endDate);

  const startMonth = startDate.toLocaleString('en-US', { month: 'short' });

  return {
    rentAmount: FinancialCalculator.formatCurrency(totalMonthlyRent, currency),
    rentAmountRaw: totalMonthlyRent,
    baseRentRaw: baseRent,
    petFee:
      petMonthlyFee > 0 ? FinancialCalculator.formatCurrency(petMonthlyFee, currency) : undefined,
    petFeeRaw: petMonthlyFee,
    petDeposit:
      petDeposit > 0 ? FinancialCalculator.formatCurrency(petDeposit, currency) : undefined,
    petDepositRaw: petDeposit,
    managementFee:
      managementFee > 0 ? FinancialCalculator.formatCurrency(managementFee, currency) : undefined,
    managementFeeRaw: managementFee,
    securityDeposit: FinancialCalculator.formatCurrency(securityDeposit, currency),
    securityDepositRaw: securityDeposit,
    currency,
    paymentFrequency: lease.fees.paymentFrequency || 'monthly',
    annualRentAmountRaw: annualRentAmount,
    annualRentAmount:
      annualRentAmount !== undefined
        ? FinancialCalculator.formatCurrency(annualRentAmount, currency)
        : undefined,
    paymentInstructions: lease.fees.paymentInstructions,
    rentDueDay: lease.fees.rentDueDay,
    lateFeeAmount: lease.fees.lateFeeAmount,
    lateFeeDays: lease.fees.lateFeeDays,
    lateFeeType: lease.fees.lateFeeType,
    lateFeePercentage: lease.fees.lateFeePercentage,
    acceptedPaymentMethod: lease.fees.acceptedPaymentMethod,
    processingFeePayer: lease.fees.processingFeePayer ?? 'landlord',
    totalExpected: payments.reduce((sum, p) => sum + (p.baseAmount || 0), 0),
    // Rent only (top-ups and repair charges have their own views), as the tenant pays it:
    // fees included, refunds taken off. Matches the tenant dashboard's "Total Rent Paid".
    totalPaid: payments
      .filter((p) => p.status === PaymentRecordStatus.PAID && FinancialCalculator.isRentCharge(p))
      .reduce((sum, p) => sum + FinancialCalculator.netPaid(p as any), 0),
    totalOwed: payments
      .filter(
        (p) =>
          (p.status === PaymentRecordStatus.PENDING || p.status === PaymentRecordStatus.OVERDUE) &&
          FinancialCalculator.isRentCharge(p)
      )
      .reduce((sum, p) => sum + FinancialCalculator.paymentTotal(p), 0),
    lastPaymentDate:
      payments
        .filter((p) => p.status === PaymentRecordStatus.PAID && p.paidAt)
        .sort((a, b) => new Date(b.paidAt!).getTime() - new Date(a.paidAt!).getTime())[0]?.paidAt ||
      null,
    nextPaymentDate: annual
      ? calculateNextAnnualPaymentDate(lease)
      : calculateNextPaymentDate(
          lease.fees.rentDueDay,
          startDate,
          lease.duration.endDate ? new Date(lease.duration.endDate) : undefined,
          lease.duration.terminationDate ? new Date(lease.duration.terminationDate) : undefined
        ),
    // First-payment breakdown (pro-rated base rent at move-in — pet fee and management fee separate)
    proRatedFirstMonthAmount: proRated.amount,
    proRatedFirstMonthFormatted: FinancialCalculator.formatCurrency(proRated.amount, currency),
    proRatedManagementFeeAmount: proRatedManagementFee,
    proRatedDays: proRated.daysCharged,
    proRatedDaysInMonth: proRated.daysInMonth,
    isFirstMonthFullMonth: proRated.isFullMonth,
    firstPaymentAmount: firstPaymentCents,
    firstPaymentAmountFormatted: FinancialCalculator.formatCurrency(firstPaymentCents, currency),
    depositAmount: depositTotal,
    depositAmountFormatted:
      depositTotal > 0 ? FinancialCalculator.formatCurrency(depositTotal, currency) : undefined,
    firstPaymentDate: startDate,
    firstPaymentMonth: startMonth,
    // Last-month breakdown (pro-rated base rent based on lease end date)
    proRatedLastMonthAmount: lastMonthProRated.amount,
    proRatedLastMonthFormatted: FinancialCalculator.formatCurrency(
      lastMonthProRated.amount,
      currency
    ),
    proRatedLastMonthDays: lastMonthProRated.daysCharged,
    proRatedLastMonthDaysInMonth: lastMonthProRated.daysInMonth,
    proRatedLastMonthDailyRate: lastMonthProRated.dailyRate,
    isLastMonthFullMonth: lastMonthProRated.isFullMonth,
  };
};

/**
 * Calculate next payment date based on rent due day and lease boundaries.
 *
 * - If the lease hasn't started yet (startDate >= today): first payment is due on move-in day.
 * - Otherwise: next occurrence of rentDueDay from today.
 * - Returns null if the next due date falls after the lease end (or termination) date.
 */
/**
 * The rent due date within the month of `monthDate`, clamped to the month's last day —
 * dayjs().date(31) in April would otherwise roll into May 1.
 */
const dueDateInMonth = (monthDate: dayjs.Dayjs, rentDueDay: number): dayjs.Dayjs => {
  const month = monthDate.startOf('month');
  return month.date(Math.min(rentDueDay, month.daysInMonth()));
};

export const calculateNextPaymentDate = (
  rentDueDay: number,
  startDate: Date,
  endDate?: Date,
  terminationDate?: Date
): Date | null => {
  const today = dayjs().startOf('day');
  const start = dayjs(startDate).startOf('day');
  const effectiveEnd = terminationDate
    ? dayjs(terminationDate).endOf('day')
    : endDate
      ? dayjs(endDate).endOf('day')
      : null;

  if (!start.isBefore(today)) {
    return effectiveEnd && start.isAfter(effectiveEnd) ? null : startDate;
  }

  const thisMonthDueDate = dueDateInMonth(today, rentDueDay);
  const nextPayment = thisMonthDueDate.isAfter(today)
    ? thisMonthDueDate
    : dueDateInMonth(today.add(1, 'month'), rentDueDay);

  if (effectiveEnd && nextPayment.isAfter(effectiveEnd)) return null;
  return nextPayment.toDate();
};

/** Next rent date for an annual lease: the next start-date anniversary, within the lease term. */
export const calculateNextAnnualPaymentDate = (
  lease: Pick<ILeaseDocument, 'duration'>
): Date | null => {
  const today = dayjs().startOf('day');
  const firstDueDate = annualRentDueDate(lease.duration.startDate, 0);

  // Up to and including the start day the first payment is next (same as monthly leases);
  // after that, the anniversary following the latest one
  let nextPayment = firstDueDate;
  const latestDueDate = latestAnnualDueDate(lease.duration.startDate, today);
  if (firstDueDate.isBefore(today) && latestDueDate) {
    const yearIndex = latestDueDate.year() - firstDueDate.year() + 1;
    nextPayment = annualRentDueDate(lease.duration.startDate, yearIndex);
  }

  const leaseEnd = lease.duration.terminationDate ?? lease.duration.endDate;
  if (leaseEnd && nextPayment.isAfter(dayjs(leaseEnd).endOf('day'))) return null;
  return nextPayment.toDate();
};

/** Only these leases can be deleted; LeaseService.deleteLease and getUserPermissions share it. */
export const DELETABLE_LEASE_STATUSES: LeaseStatus[] = [LeaseStatus.DRAFT, LeaseStatus.CANCELLED];

/**
 * What the current user may do with a lease. Managers and above act on any lease; management
 * staff only on leases under their control (`isUnderUserControl`: they manage or are assigned
 * to the lease's property, or created the lease). Staff edits still go to a manager for approval.
 */
export const getUserPermissions = (
  lease: ILeaseDocument,
  user: any,
  { isUnderUserControl = false }: { isUnderUserControl?: boolean } = {}
): any => {
  const role = convertUserRoleToEnum(user.client.role);

  const isSuperAdmin = role === IUserRole.SUPER_ADMIN || role === IUserRole.ROOT_ADMIN;
  const isAdmin = role === IUserRole.ADMIN;
  const isManager = role === IUserRole.MANAGER;
  const isStaff = role === IUserRole.STAFF;
  const isManagerOrAbove = isSuperAdmin || isAdmin || isManager;
  const isManagementStaffInControl =
    isStaff && user.employeeInfo?.department === 'management' && isUnderUserControl;
  const canManageLease = isManagerOrAbove || isManagementStaffInControl;

  const isClosed = [LeaseStatus.TERMINATED, LeaseStatus.CANCELLED, LeaseStatus.EXPIRED].includes(
    lease.status as LeaseStatus
  );
  // Open payments/inspections are checked by LeaseService.deleteLease itself
  const isDeletableStatus = DELETABLE_LEASE_STATUSES.includes(lease.status as LeaseStatus);

  // Closed leases: only super-admins can edit (limited to internalNotes)
  const canEdit = isClosed ? isSuperAdmin : canManageLease;

  return {
    canEdit,
    limitedEdit: isClosed && isSuperAdmin,
    canDelete: canManageLease && isDeletableStatus,
    canTerminate: isManagerOrAbove,
    canActivate: isManagerOrAbove,
    canDownload: true,
    canViewDocuments: true,
    canUploadDocuments: isManagerOrAbove || isStaff,
    canViewActivity: isManagerOrAbove || isStaff,
    canViewFinancials: true,
    canManageSignatures: isManagerOrAbove,
    canGeneratePDF: true,
  };
};

export const buildLeaseTimeline = (lease: ILeaseDocument): any => {
  const now = new Date();
  const startDate = new Date(lease.duration.startDate);
  const isTerminated = lease.status === LeaseStatus.TERMINATED;
  // A terminated lease ends on its termination date, not its original end date
  const endDate = new Date(
    (isTerminated && lease.duration.terminationDate) || lease.duration.endDate
  );

  const daysRemaining = calcDaysRemaining(endDate, now);
  const daysElapsed = calcDaysElapsed(startDate, now);

  return {
    created: lease.createdAt,
    signed: lease.signedDate,
    startDate: lease.duration.startDate,
    endDate: lease.duration.endDate,
    terminationDate: lease.duration.terminationDate,
    moveInDate: lease.duration.moveInDate,
    daysRemaining,
    daysElapsed,
    isActive: lease.status === LeaseStatus.ACTIVE,
    isTerminated,
    isExpiringSoon: !isTerminated && daysRemaining > 0 && daysRemaining <= 60,
    progress: calcLeaseProgress(daysElapsed, daysRemaining),
  };
};

const FULL_DOCUMENT_HISTORY_ROLES = [
  IUserRole.SUPER_ADMIN,
  IUserRole.ROOT_ADMIN,
  IUserRole.ADMIN,
  IUserRole.MANAGER,
  IUserRole.STAFF,
];

/**
 * Staff see every document version; everyone else (tenants) only the current, non-internal
 * ones — the agreement, the signed copy and supporting documents.
 */
export const filterDocumentsByRole = (documents: any[], role: IUserRole): any[] => {
  if (FULL_DOCUMENT_HISTORY_ROLES.includes(role)) {
    return documents;
  }

  return documents.filter((doc) => !doc.isInternal && doc.status === 'active');
};

export const constructActivityFeed = (lease: ILeaseDocument): any[] => {
  const activities: any[] = [];

  // The record, not the agreement: a paper lease is often entered after it was signed
  activities.push({
    type: 'created',
    description: 'Lease record created',
    timestamp: lease.createdAt,
    user: lease.createdBy,
  });

  if (lease.lastModifiedBy && lease.lastModifiedBy.length > 0) {
    lease.lastModifiedBy.forEach((mod) => {
      activities.push({
        type: mod.action,
        description: `Lease ${mod.action}`,
        timestamp: mod.date,
        user: mod.userId,
        userName: mod.name,
      });
    });
  }

  if (lease.approvalDetails && lease.approvalDetails.length > 0) {
    lease.approvalDetails.forEach((approval) => {
      const description =
        approval.action === 'rejected' && approval.rejectionReason
          ? `Lease ${approval.action}: ${approval.rejectionReason}`
          : `Lease ${approval.action}`;

      activities.push({
        type: approval.action,
        description,
        timestamp: approval.timestamp,
        user: approval.actor,
        notes: approval.notes,
        rejectionReason: approval.rejectionReason,
        metadata: approval.metadata,
      });
    });
  }

  if (lease.eSignature?.sentAt) {
    activities.push({
      type: 'sent',
      description: 'Lease sent for signature',
      timestamp: lease.eSignature.sentAt,
    });
  }

  if (lease.signatures && lease.signatures.length > 0) {
    lease.signatures.forEach((signature) => {
      activities.push({
        type: 'signed',
        // Roles are stored snake_case ('property_manager')
        description: `Lease signed by ${signature.role.replace(/_/g, ' ')}`,
        timestamp: signature.signedAt,
        user: signature.userId,
        role: signature.role,
        signatureMethod: signature.signatureMethod,
      });
    });
  }

  if (lease.signedDate && (!lease.signatures || lease.signatures.length === 0)) {
    activities.push({
      type: 'signed',
      description: 'Lease signed by all parties',
      timestamp: lease.signedDate,
    });
  }

  if (lease.activatedAt) {
    activities.push({
      type: 'activated',
      description: 'Lease activated',
      timestamp: lease.activatedAt,
      user: lease.activatedBy,
    });
  }

  if (lease.status === LeaseStatus.TERMINATED && lease.duration.terminationDate) {
    activities.push({
      type: 'terminated',
      description: lease.terminationReason
        ? `Lease terminated: ${lease.terminationReason}`
        : 'Lease terminated',
      timestamp: lease.duration.terminationDate,
    });
  }

  return activities.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
  );
};

/**
 * Calculates renewal-related metadata for a given lease, such as how many days remain
 * until expiry and whether the lease is within the renewal notification window.
 *
 * Only intended to be called for active or `draft_renewal` leases to avoid unnecessary
 * computation on leases that are not eligible for renewal.
 *
 * If the lease does not have a valid `duration.endDate`, or the end date cannot be
 * interpreted as a valid date, the function returns `null` to signal that renewal
 * metadata cannot be computed safely.
 *
 * @param lease - The lease document for which renewal metadata should be calculated.
 * @param includeFormData - Optional flag indicating whether to include additional
 *   form-related data in the returned metadata object. Defaults to `false`.
 * @returns An object containing computed renewal metadata (for example, days until
 *   expiry and flags indicating whether the lease is within the renewal window),
 *   or `null` if the metadata cannot be determined.
 */
const petPolicyInMajorUnits = (petPolicy: ILeaseDocument['petPolicy']): Record<string, any> => {
  if (!petPolicy) return {};
  const plainPetPolicy =
    typeof (petPolicy as any).toObject === 'function' ? (petPolicy as any).toObject() : petPolicy;
  return {
    ...plainPetPolicy,
    ...(plainPetPolicy.deposit != null && {
      deposit: FinancialCalculator.fromCents(plainPetPolicy.deposit),
    }),
    ...(plainPetPolicy.monthlyFee != null && {
      monthlyFee: FinancialCalculator.fromCents(plainPetPolicy.monthlyFee),
    }),
  };
};

export function calculateRenewalMetadata(lease: ILeaseDocument, includeFormData = false) {
  // Validate that lease has a duration and endDate
  if (!lease.duration?.endDate) {
    return null;
  }

  const endDate = new Date(lease.duration.endDate);

  // Validate that endDate is a valid date
  if (isNaN(endDate.getTime())) {
    return null;
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  endDate.setHours(0, 0, 0, 0);

  const daysUntilExpiry = calcDaysRemaining(endDate, today);

  const renewalWindowDays = lease.renewalOptions?.noticePeriodDays || DEFAULT_NOTICE_PERIOD_DAYS;
  const isWithinWindow = daysUntilExpiry <= renewalWindowDays && daysUntilExpiry > 0;

  // Calculate renewal dates - start 1 day after current lease end
  const renewalStartDate = new Date(endDate);
  renewalStartDate.setDate(endDate.getDate() + 1);

  const renewalMonths = lease.renewalOptions?.renewalTermMonths || 12;
  const renewalEndDate = new Date(renewalStartDate);
  renewalEndDate.setMonth(renewalStartDate.getMonth() + renewalMonths);

  // Pre-calculate form initial values for renewal
  // Public ids only (pid, unit puid); the manager and tenant uids are added by getRenewalFormData
  const renewalFormData = {
    property: {
      pid: lease.propertyInfo?.pid || '',
      puid: lease.propertyUnitInfo?.puid || '',
      address: lease.propertyInfo?.address || '',
    },
    tenant: {
      fullname: lease.tenantInfo?.fullname || '',
    },
    duration: {
      startDate: renewalStartDate.toISOString().split('T')[0],
      endDate: renewalEndDate.toISOString().split('T')[0],
      moveInDate: renewalStartDate.toISOString().split('T')[0],
    },
    // Money fields are major units (e.g. dollars) — the renewal endpoint converts them back to cents
    fees: {
      rentAmount: FinancialCalculator.fromCents(lease.fees?.rentAmount || 0),
      currency: lease.fees?.currency || 'USD',
      rentDueDay: lease.fees?.rentDueDay || 1,
      securityDeposit: FinancialCalculator.fromCents(lease.fees?.securityDeposit || 0),
      lateFeeAmount: FinancialCalculator.fromCents(lease.fees?.lateFeeAmount || 0),
      lateFeeDays: lease.fees?.lateFeeDays || DEFAULT_LATE_FEE_GRACE_DAYS,
      lateFeeType: lease.fees?.lateFeeType || 'fixed',
      lateFeePercentage: lease.fees?.lateFeePercentage,
      acceptedPaymentMethod: Array.isArray(lease.fees?.acceptedPaymentMethod)
        ? lease.fees?.acceptedPaymentMethod?.[0]
        : lease.fees?.acceptedPaymentMethod || '',
      // A renewal keeps how rent is paid unless the form changes it
      paymentFrequency: lease.fees?.paymentFrequency || 'monthly',
      ...(lease.fees?.paymentFrequency === 'annual' && {
        annualRentAmount: FinancialCalculator.fromCents(lease.fees?.annualRentAmount || 0),
      }),
      paymentInstructions: lease.fees?.paymentInstructions || '',
      processingFeePayer: lease.fees?.processingFeePayer || 'landlord',
    },
    type: lease.type,
    signingMethod: lease.signingMethod,
    renewalOptions: {
      autoRenew: lease.renewalOptions?.autoRenew || false,
      renewalTermMonths: lease.renewalOptions?.renewalTermMonths || 12,
      noticePeriodDays: lease.renewalOptions?.noticePeriodDays || DEFAULT_NOTICE_PERIOD_DAYS,
      autoApproveRenewal: lease.renewalOptions?.autoApproveRenewal ?? false,
      daysBeforeExpiryToGenerateRenewal: lease.renewalOptions?.daysBeforeExpiryToGenerateRenewal,
      daysBeforeExpiryToAutoSendSignature:
        lease.renewalOptions?.daysBeforeExpiryToAutoSendSignature,
    },
    status: lease.status,
    petPolicy: petPolicyInMajorUnits(lease.petPolicy),
    utilitiesIncluded: lease.utilitiesIncluded || [],
    legalTerms: lease.legalTerms || '',
    coTenants: lease.coTenants || [],
    templateType: lease.templateType || '',
    leaseNumber: lease.leaseNumber || '',
  };

  return {
    daysUntilExpiry,
    renewalWindowDays,
    isEligible: isWithinWindow,
    canRenew: isWithinWindow,
    ineligibilityReason:
      daysUntilExpiry < 0
        ? 'Lease has already expired'
        : daysUntilExpiry > renewalWindowDays
          ? `Renewal not yet available. You can renew this lease ${renewalWindowDays} days before expiry (in ${
              daysUntilExpiry - renewalWindowDays
            } days)`
          : null,
    renewalDates: {
      startDate: renewalStartDate.toISOString().split('T')[0],
      endDate: renewalEndDate.toISOString().split('T')[0],
      moveInDate: renewalStartDate.toISOString().split('T')[0],
    },
    // renewalFormData is now available via separate endpoint: GET /leases/:cuid/:luid/renewal-form-data
    renewalFormData: includeFormData ? renewalFormData : undefined,
  };
}

const findActiveLeaseDocument = (lease: ILeaseDocument, documentType: LeaseDocumentType) =>
  lease.leaseDocuments?.find((doc) => doc.documentType === documentType && doc.status === 'active');

/**
 * Returns the active (unsigned) lease agreement PDF — the document sent out for e-signature.
 */
export const findActiveLeaseAgreement = (lease: ILeaseDocument) =>
  findActiveLeaseDocument(lease, 'lease_agreement');

/**
 * Returns the lease's contract PDF: the executed copy once one is stored, else the agreement.
 */
export const findActiveLeasePDF = (lease: ILeaseDocument) =>
  findActiveLeaseDocument(lease, 'signed_lease') || findActiveLeaseAgreement(lease);

/** A populated ref (document) or a raw ObjectId/string, as a string id */
export const getRefIdString = (ref: unknown): string => {
  const maybeDoc = ref as { _id?: unknown } | null;
  return String(maybeDoc && typeof maybeDoc === 'object' && maybeDoc._id ? maybeDoc._id : ref);
};

export const buildSignedLeaseFilename = (leaseNumber: string, suffix: string) =>
  `signed_${leaseNumber}_${suffix}.pdf`;

/**
 * Lease signatures for signers recorded by hand. Only the tenant and the recording manager
 * have accounts on the lease; co-tenants and external landlords are identified by name/email.
 * A tenant signature is added when none is listed — an active lease requires one.
 */
export const buildManualSignatures = (
  lease: Pick<ILeaseDocument, 'tenantId'>,
  signedBy: IManualSigner[],
  recordedByUserId: string,
  signedAt: Date
): ILeaseSignature[] => {
  const tenantUserId = new Types.ObjectId(getRefIdString(lease.tenantId));
  const resolveUserId = (role: string): Types.ObjectId | undefined => {
    if (role === 'tenant') return tenantUserId;
    if (role === 'property_manager') return new Types.ObjectId(recordedByUserId);
    return undefined;
  };

  const signatures: ILeaseSignature[] = signedBy.map((signer) => {
    const signerInfo = { name: signer.name, email: signer.email };
    return {
      signatureMethod: 'manual',
      userId: resolveUserId(signer.role),
      role: signer.role,
      signedAt,
      signerInfo,
      coTenantInfo: signer.role === 'co_tenant' ? signerInfo : undefined,
      landlordInfo: signer.role === 'landlord' ? signerInfo : undefined,
    } as ILeaseSignature;
  });

  if (!signedBy.some((signer) => signer.role === 'tenant')) {
    signatures.unshift({
      signatureMethod: 'manual',
      userId: tenantUserId,
      role: 'tenant',
      signedAt,
    } as ILeaseSignature);
  }
  return signatures;
};

// Statuses a lease can only reach after its contract was executed (the model requires
// signedDate + signatures for ACTIVE, and the others are only entered from ACTIVE).
const SIGNED_LEASE_STATUSES: LeaseStatus[] = [
  LeaseStatus.ACTIVE,
  LeaseStatus.EXPIRED,
  LeaseStatus.TERMINATED,
  LeaseStatus.COMPLETED,
];

/**
 * True once the lease contract has been fully signed at least once — manual signing sets
 * signedDate, a completed e-signature sets eSignature.status 'signed', and manual activation
 * moves the lease to ACTIVE. A partially signed envelope does not count: a decline/expiry
 * reverts the lease to draft with those signatures still recorded.
 */
export const hasLeaseBeenSigned = (
  lease: Pick<ILeaseDocument, 'signedDate' | 'eSignature' | 'status'>
): boolean =>
  !!lease.signedDate ||
  lease.eSignature?.status === ILeaseESignatureStatusEnum.SIGNED ||
  SIGNED_LEASE_STATUSES.includes(lease.status);

// Untyped uploads are the contract itself until the first signature, then supporting documents
// that must never replace the signed agreement. Explicit types (generated agreement PDF) are kept.
export const assignUploadedLeaseDocumentTypes = <T extends { documentType?: string }>(
  lease: Pick<ILeaseDocument, 'signedDate' | 'eSignature' | 'status'>,
  uploadResults: T[]
): T[] => {
  const defaultType = hasLeaseBeenSigned(lease) ? 'other' : 'lease_agreement';
  return uploadResults.map((upload) =>
    upload.documentType ? upload : { ...upload, documentType: defaultType }
  );
};

export const queueLeasePdf = (
  queueFactory: QueueFactory,
  lease: ILeaseDocument,
  actorId: string,
  options: Pick<PdfJobData, 'templateType' | 'senderInfo'> = {}
) =>
  (queueFactory.getQueue('pdfGeneratorQueue') as PdfQueue).addToPdfQueue({
    resource: {
      resourceId: lease._id.toString(),
      resourceName: 'lease',
      actorId,
      resourceType: 'document',
      fieldName: 'leaseDocument',
    },
    cuid: lease.cuid,
    templateType:
      options.templateType ||
      lease.templateType ||
      determineTemplateType(lease.property?.propertyType || ''),
    senderInfo: options.senderInfo,
  });

/**
 * Builds BoldSign sender info from client profile.
 * Falls back to env defaults for non-enterprise accounts.
 */
export const buildSenderInfo = (client: IClientDocument): { email: string; name: string } => {
  if (
    client.accountType?.isEnterpriseAccount &&
    client.companyProfile?.companyEmail &&
    client.companyProfile?.legalEntityName
  ) {
    return {
      email: client.companyProfile.companyEmail,
      name: client.companyProfile.legalEntityName,
    };
  }
  return {
    email: envVariables.BOLDSIGN.DEFAULT_SENDER_EMAIL,
    name: envVariables.BOLDSIGN.DEFAULT_SENDER_NAME,
  };
};

/**
 * Creates a system-level request context for cron/background calls
 * that need to invoke service methods expecting IRequestContext.
 */
export const createSystemContext = (cuid: string, luid: string): IRequestContext =>
  ({
    request: { params: { cuid, luid } } as any,
    currentuser: { uid: 'system', sub: 'system', client: { cuid, role: 'admin' } } as any,
  }) as IRequestContext;

export type LandlordInfo = {
  landlordName?: string;
  landlordAddress?: string;
  landlordEmail?: string;
  landlordPhone?: string;
  isExternalOwner?: boolean;
  managementCompanyName?: string;
  managementCompanyAddress?: string;
  managementCompanyEmail?: string;
  managementCompanyPhone?: string;
};

interface LandlordInfoDAOs {
  propertyDAO: PropertyDAO;
  profileDAO: ProfileDAO;
  clientDAO: ClientDAO;
}

/**
 * Resolves landlord / management company info for a property.
 * Pass `requireManagementAuth: true` when the caller needs the property
 * to be explicitly authorized for management (e.g. lease creation).
 */
export async function buildLandlordInfo(
  cuid: string,
  propertyId: string,
  daos: LandlordInfoDAOs,
  options?: { requireManagementAuth?: boolean }
): Promise<LandlordInfo> {
  const { clientDAO, propertyDAO, profileDAO } = daos;

  const client = await clientDAO.getClientByCuid(cuid);
  if (!client) {
    throw new BadRequestError({ message: 'Client not found' });
  }

  const property = await propertyDAO.findFirst(
    { _id: propertyId, cuid, deletedAt: null },
    { select: '+owner +authorization' }
  );

  if (!property) {
    throw new BadRequestError({ message: 'Property not found' });
  }

  if (options?.requireManagementAuth && !property.isManagementAuthorized()) {
    throw new BadRequestError({
      message: 'Property has not been authorized for management.',
    });
  }

  let managementInfo;
  if (client.accountType.isEnterpriseAccount && client.companyProfile) {
    managementInfo = {
      managementCompanyName: client.companyProfile?.legalEntityName,
      managementCompanyAddress: client.companyProfile?.companyAddress,
      managementCompanyEmail: client.companyProfile?.companyEmail,
      managementCompanyPhone: client.companyProfile?.companyPhone,
    };

    if (property.owner?.type === OwnershipType.EXTERNAL_OWNER && property.owner.name) {
      return {
        ...managementInfo,
        landlordName: property.owner.name,
        landlordAddress: property.owner.notes || 'N/A',
        landlordEmail: property.owner.email || 'N/A',
        landlordPhone: property.owner.phone || 'N/A',
        isExternalOwner: true,
      };
    }

    if (property.owner?.type === OwnershipType.COMPANY_OWNED) {
      return {
        landlordName: client.companyProfile?.legalEntityName || 'N/A',
        landlordAddress: client.companyProfile?.companyAddress || 'N/A',
        landlordEmail: client.companyProfile?.companyEmail || 'N/A',
        landlordPhone: client.companyProfile?.companyPhone || 'N/A',
        isExternalOwner: false,
      };
    }
  }

  if (!client.accountType.isEnterpriseAccount) {
    if (
      (property.owner?.type === OwnershipType.SELF_OWNED ||
        property.owner?.type === OwnershipType.EXTERNAL_OWNER) &&
      property.owner.name
    ) {
      return {
        landlordName: property.owner.name,
        landlordAddress: property.owner.notes || 'N/A',
        landlordEmail: property.owner.email || 'N/A',
        landlordPhone: property.owner.phone || 'N/A',
        isExternalOwner: false,
      };
    }
  }

  const profile = (await profileDAO.findFirst(
    { user: client.accountAdmin.toString() },
    { populate: 'user' }
  )) as unknown as IProfileWithUser;

  return {
    landlordName:
      client.companyProfile?.legalEntityName ||
      `${profile.personalInfo.firstName} ${profile.personalInfo.lastName}`,
    landlordAddress:
      client.companyProfile?.companyAddress || profile.personalInfo.location || 'N/A',
    landlordEmail: client.companyProfile?.companyEmail || `${profile.user.email || 'N/A'}`,
    landlordPhone:
      client.companyProfile?.companyPhone || `${profile.personalInfo.phoneNumber || 'N/A'}`,
    isExternalOwner: false,
  };
}

/**
 * Throws when the property fails the ownership rules for leasing (approved, management
 * authorized, ownership verified) — whether it was created by form or CSV import.
 * Pass `requireManagementAuth: false` for signing/activation, where an external owner without a
 * management agreement signs directly.
 */
export function assertPropertyLeasable(
  property: LeasingCheckFields,
  options?: { requireManagementAuth?: boolean }
): void {
  const block = getPropertyLeasingBlock(property, options);
  if (block) {
    throw new BadRequestError({ message: t(PROPERTY_LEASING_BLOCK_MESSAGE_KEYS[block]) });
  }
}
