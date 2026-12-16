import { z } from 'zod';
import dayjs from 'dayjs';
import { LeaseTerminationReasonCode } from '@interfaces/lease.interface';

import {
  partialWithoutDefaults,
  shortUidString,
  optionalBlank,
  calendarDate,
} from '../UtilsValidation';

// Enum Schemas
export const LeaseStatusEnum = z.enum([
  'draft',
  'pending_signature',
  'active',
  'expired',
  'terminated',
  'cancelled',
]);

export const LeaseTypeEnum = z.enum(['fixed_term', 'month_to_month']);

export const SigningMethodEnum = z.enum(['electronic', 'manual', 'pending']);

export const PaymentMethodEnum = z.enum([
  'auto-debit',
  'cash',
  'e-transfer',
  'check',
  'bank-transfer',
]);
export const ProcessingFeePayerEnum = z.enum(['landlord', 'tenant']);
export const RentPaymentFrequencyEnum = z.enum(['monthly', 'annual']);

export const UtilityEnum = z.enum([
  'water',
  'gas',
  'electricity',
  'internet',
  'cable',
  'trash',
  'sewer',
  'heating',
  'cooling',
]);

export const SignatureRoleEnum = z.enum(['tenant', 'co_tenant', 'landlord', 'property_manager']);

export const SignatureActionEnum = z.enum(['send', 'cancel']);

export const ESignatureProviderEnum = z.enum(['hellosign', 'boldsign', 'docusign', 'pandadoc']);

export const ESignatureStatusEnum = z.enum(['draft', 'sent', 'signed', 'declined', 'voided']);

// Mirrors the templateType enum on the lease model
export const LeaseTemplateTypeEnum = z.enum([
  'generic',
  'residential-single-family',
  'residential-apartment',
  'commercial-office',
  'commercial-retail',
  'short-term-rental',
]);

const OptionalTemplateTypeSchema = optionalBlank(LeaseTemplateTypeEnum);

// Lease-level toggles persisted on the lease model (read by PDF generation, payments, inspections)
const LeaseOptionFlagsSchema = z.object({
  includeManagementFee: z.boolean().optional(),
  includeParkingInfo: z.boolean().optional(),
  generateFirstPaymentOnActivation: z.boolean().optional(),
  autoScheduleInspection: z
    .object({
      moveIn: z.boolean(),
      moveOut: z.boolean(),
    })
    .optional(),
});

// Nested Object Schemas
// Annual leases also send annualRentAmount; the service then sets rentAmount to annual / 12
// and applies the annual rules (see applyRentFrequencyRules in leaseHelpers).
export const LeaseFeesSchema = z.object({
  rentAmount: z.coerce.number().positive('Monthly rent must be a positive number'),
  paymentFrequency: RentPaymentFrequencyEnum.optional(),
  // 0 is allowed here (monthly forms send it); annual leases are checked by the service
  annualRentAmount: z.coerce.number().min(0, 'Annual rent cannot be negative').optional(),
  paymentInstructions: z
    .string()
    .trim()
    .max(1000, 'Payment instructions cannot exceed 1000 characters')
    .optional(),
  currency: z.string().length(3, 'Currency must be a 3-letter code').default('USD'),
  rentDueDay: z.coerce.number().int().min(1, 'Rent due day must be between 1-31').max(31),
  securityDeposit: z.coerce.number().min(0, 'Security deposit must be non-negative'),
  lateFeeAmount: z.coerce.number().min(0, 'Late fee amount must be non-negative').optional(),
  lateFeeDays: z.coerce.number().int().min(1, 'Late fee days must be at least 1').optional(),
  lateFeeType: z.enum(['fixed', 'percentage']).optional(),
  lateFeePercentage: z.coerce
    .number()
    .min(0, 'Late fee percentage must be non-negative')
    .max(100, 'Late fee percentage cannot exceed 100')
    .optional(),
  acceptedPaymentMethod: optionalBlank(PaymentMethodEnum),
  // Facility wallet: the property owns the facility list; a lease opts in and may override amounts
  facility: z
    .object({
      enabled: z.boolean(),
      overrides: z
        .array(
          z.object({
            itemKey: shortUidString,
            amountInCents: z.number().int().min(0, 'Amount cannot be negative'),
          })
        )
        .max(30)
        .optional(),
    })
    .optional(),
  processingFeePayer: ProcessingFeePayerEnum.default('landlord'),
});

export const LeaseDurationSchema = z.object({
  startDate: calendarDate('Start date must be a valid date'),
  endDate: calendarDate('End date must be a valid date'),
  moveInDate: calendarDate('Move-in date must be a valid date').optional(),
  moveOutDate: calendarDate('Move-out date must be a valid date').optional(),
  terminationDate: calendarDate('Termination date must be a valid date').optional(),
});

// Public ids only: pid, unit puid and the manager's user uid (resolved within the client)
export const LeasePropertySchema = z.object({
  pid: shortUidString,
  address: z.string().min(5, 'Property address must be at least 5 characters').optional(),
  puid: optionalBlank(shortUidString),
  managedBy: optionalBlank(shortUidString),
});

export const CoTenantSchema = z.object({
  name: z.string().min(2, 'Co-tenant name must be at least 2 characters'),
  email: z.string().email('Invalid email format'),
  phone: z.string().min(10, 'Phone number must be at least 10 characters'),
  occupation: z.string().optional(),
});

export const PetPolicySchema = z.object({
  allowed: z.boolean().optional(),
  types: z.array(z.string()).optional(),
  maxPets: z.coerce.number().int().min(0).optional(),
  deposit: z.coerce.number().min(0, 'Pet deposit must be non-negative').optional(),
  monthlyFee: z.coerce.number().min(0, 'Pet monthly fee must be non-negative').optional(),
});

// Base object kept separate so .partial() can be called in Update/Renew schemas
// (ZodEffects from superRefine does not support .partial())
const RenewalOptionsBaseSchema = z.object({
  autoRenew: z.boolean().default(false),
  daysBeforeExpiryToGenerateRenewal: z.coerce.number().min(0).optional(),
  daysBeforeExpiryToAutoSendSignature: z.coerce.number().min(0).optional(),
  enableAutoSendForSignature: z.boolean().optional(),
  noticePeriodDays: z.coerce.number().int().min(0).optional(),
  renewalTermMonths: z.coerce.number().int().min(0).optional(),
  autoApproveRenewal: z.boolean().optional(),
});

export const RenewalOptionsSchema = RenewalOptionsBaseSchema.superRefine((data, ctx) => {
  if (!data.autoRenew) return;
  if ((data.noticePeriodDays ?? 0) < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_small,
      minimum: 1,
      inclusive: true,
      origin: 'number',
      message: 'Notice period must be at least 1 day',
      path: ['noticePeriodDays'],
    });
  }
  if ((data.renewalTermMonths ?? 0) < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_small,
      minimum: 1,
      inclusive: true,
      origin: 'number',
      message: 'Renewal term must be at least 1 month',
      path: ['renewalTermMonths'],
    });
  }
  if ((data.daysBeforeExpiryToGenerateRenewal ?? 0) < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_small,
      minimum: 1,
      inclusive: true,
      origin: 'number',
      message: 'Days before expiry to generate renewal must be at least 1',
      path: ['daysBeforeExpiryToGenerateRenewal'],
    });
  }
  if ((data.daysBeforeExpiryToAutoSendSignature ?? 0) < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_small,
      minimum: 1,
      inclusive: true,
      origin: 'number',
      message: 'Days before expiry to auto-send signature must be at least 1',
      path: ['daysBeforeExpiryToAutoSendSignature'],
    });
  }
});

export const InternalNoteSchema = z.object({
  note: z
    .string()
    .trim()
    .min(1, 'Note text cannot be empty')
    .max(2000, 'Note text cannot exceed 2000 characters'),
  html: z.string().trim().max(10000, 'Note HTML cannot exceed 10000 characters').optional(),
  author: z.string().min(1, 'Author name is required'),
  // the author's user uid; a new note without one is attributed to the current user
  authorId: optionalBlank(shortUidString),
  timestamp: z.union([z.date(), z.string()]).optional(),
});

export const LegalTermsSchema = z.object({
  text: z.string().max(10000, 'Legal terms text must be at most 10000 characters').optional(),
  html: z.string().max(15000, 'Legal terms HTML must be at most 15000 characters').optional(),
  url: z.string().url('Invalid URL format for legal terms').optional(),
});

// Renewal payload mirrors the renewal form data (GET lease_renewal); money is in major units and
// converted to cents by the service. Currency is omitted — a renewal keeps the original lease currency.
export const RenewLeaseSchema = z.object({
  duration: LeaseDurationSchema.pick({ startDate: true, endDate: true, moveInDate: true })
    .partial()
    .optional(),
  fees: partialWithoutDefaults(LeaseFeesSchema.omit({ currency: true })).optional(),
  petPolicy: PetPolicySchema.optional(),
  renewalOptions: partialWithoutDefaults(RenewalOptionsBaseSchema).optional(),
  utilitiesIncluded: z.array(UtilityEnum).optional(),
  coTenants: z.array(CoTenantSchema).optional(),
  legalTerms: optionalBlank(LegalTermsSchema),
  // Renewal takes a single free-text note; the service wraps it into an internal note entry
  internalNotes: z.string().trim().max(2000, 'Note text cannot exceed 2000 characters').optional(),
  // A renewal keeps the lease's property, unit and tenant: pid, puid and the tenant's uid, when
  // sent, must name the lease being renewed. managedBy (a user uid) reassigns the renewal's manager.
  property: z
    .object({
      pid: optionalBlank(shortUidString),
      puid: optionalBlank(shortUidString),
      managedBy: optionalBlank(shortUidString),
    })
    .optional(),
  tenantInfo: z.object({ uid: optionalBlank(shortUidString) }).optional(),
});

// firstName/lastName are required by the service only when inviting a new tenant by email
export const TenantInfoSchema = z.object({
  // an existing tenant's user uid
  uid: optionalBlank(shortUidString),
  email: z.string().email('Invalid email format').or(z.literal('')).nullable().optional(),
  firstName: z.string().trim().max(50, 'First name must be at most 50 characters').optional(),
  lastName: z.string().trim().max(50, 'Last name must be at most 50 characters').optional(),
});

export const LeaseDocumentItemSchema = z.object({
  documentType: z
    .enum(['lease_agreement', 'addendum', 'amendment', 'renewal', 'termination', 'other'])
    .optional(),
  filename: z.string().min(1, 'Filename is required'),
  url: z.string().url('Document URL must be valid'),
  key: z.string().min(1, 'Document key is required'),
  mimeType: z.string().optional(),
  size: z.number().int().positive('File size must be positive').optional(),
  uploadedBy: z.string().optional(),
  uploadedAt: z.coerce.date().optional(),
});

// E-Signature Schema
export const ESignatureSchema = z.object({
  provider: ESignatureProviderEnum.optional(),
  envelopeId: z.string().optional(),
  status: ESignatureStatusEnum.optional(),
  sentAt: z.coerce.date().optional(),
  completedAt: z.coerce.date().optional(),
  signingUrl: z.string().url('Signing URL must be valid').optional(),
  declinedReason: z.string().max(500, 'Declined reason must be at most 500 characters').optional(),
});

const BaseLeaseSchemaObject = z.object({
  cuid: z.string().min(1, 'Client ID is required'),
  tenantInfo: TenantInfoSchema,
  property: LeasePropertySchema,
  duration: LeaseDurationSchema,
  fees: LeaseFeesSchema,
  type: LeaseTypeEnum,
  signingMethod: SigningMethodEnum.optional(),
  eSignature: ESignatureSchema.optional(),
  utilitiesIncluded: z.array(UtilityEnum).optional(),
  coTenants: z.array(CoTenantSchema).optional(),
  petPolicy: PetPolicySchema.optional(),
  renewalOptions: RenewalOptionsSchema.optional(),
  legalTerms: LegalTermsSchema.optional(),
  internalNotes: z.array(InternalNoteSchema).optional(),
  leaseDocument: z.array(LeaseDocumentItemSchema).optional(),
  templateType: OptionalTemplateTypeSchema,
  ...LeaseOptionFlagsSchema.shape,
});

export const CreateLeaseSchema = BaseLeaseSchemaObject.omit({ cuid: true })
  .refine(
    (data) => {
      return (
        !!data.tenantInfo.uid || (data.tenantInfo.email && data.tenantInfo.email.trim() !== '')
      );
    },
    {
      message: 'Either tenant ID or email is required',
      path: ['tenantInfo'],
    }
  )
  .refine(
    (data) => {
      const start = new Date(data.duration.startDate);
      const end = new Date(data.duration.endDate);
      return end > start;
    },
    {
      message: 'End date must be after start date',
      path: ['duration', 'endDate'],
    }
  )
  .refine(
    (data) => {
      if (data.duration.moveInDate) {
        const start = new Date(data.duration.startDate);
        const moveIn = new Date(data.duration.moveInDate);
        return moveIn >= start;
      }
      return true;
    },
    {
      message: 'Move-in date cannot be before start date',
      path: ['duration', 'moveInDate'],
    }
  );

// status and eSignature are deliberately absent: they only change through the lease
// lifecycle endpoints (activate, signature request, terminate) and signing webhooks
export const UpdateLeaseSchema = z
  .object({
    property: LeasePropertySchema.partial().optional(),
    duration: LeaseDurationSchema.partial().optional(),
    fees: partialWithoutDefaults(LeaseFeesSchema).optional(),
    type: LeaseTypeEnum.optional(),
    signingMethod: SigningMethodEnum.optional(),
    utilitiesIncluded: z.array(UtilityEnum).optional(),
    coTenants: z.array(CoTenantSchema).optional(),
    petPolicy: PetPolicySchema.partial().optional(),
    renewalOptions: partialWithoutDefaults(RenewalOptionsBaseSchema).optional(),
    legalTerms: LegalTermsSchema.optional(),
    internalNotes: z.array(InternalNoteSchema).optional(),
    leaseDocument: z.array(LeaseDocumentItemSchema).optional(),
    templateType: OptionalTemplateTypeSchema,
    ...LeaseOptionFlagsSchema.shape,
  })
  .refine(
    (data) => {
      // Prevent modification of immutable fields
      const immutableFields = ['tenantId', 'cuid', 'luid', 'leaseNumber', 'createdAt', 'createdBy'];
      const providedFields = Object.keys(data);
      const attemptedImmutable = providedFields.filter((field) => immutableFields.includes(field));

      return attemptedImmutable.length === 0;
    },
    {
      message: 'Cannot modify immutable fields (tenant, identifiers, creation data)',
      path: ['immutableFields'],
    }
  )
  .refine(
    (data) => {
      if (data.duration?.startDate && data.duration?.endDate) {
        const start = new Date(data.duration.startDate);
        const end = new Date(data.duration.endDate);
        return end > start;
      }
      return true;
    },
    {
      message: 'End date must be after start date',
      path: ['duration', 'endDate'],
    }
  )
  .refine(
    (data) => {
      if (data.duration?.moveInDate && data.duration?.startDate) {
        const start = new Date(data.duration.startDate);
        const moveIn = new Date(data.duration.moveInDate);
        return moveIn >= start;
      }
      return true;
    },
    {
      message: 'Move-in date cannot be before start date',
      path: ['duration', 'moveInDate'],
    }
  )
  .refine(
    (data) => {
      // Validate fee changes are reasonable
      if (data.fees?.rentAmount !== undefined && data.fees.rentAmount <= 0) {
        return false;
      }
      if (data.fees?.securityDeposit !== undefined && data.fees.securityDeposit < 0) {
        return false;
      }
      return true;
    },
    {
      message: 'Fee amounts must be valid (monthly rent > 0, security deposit >= 0)',
      path: ['fees'],
    }
  );

export const FilterLeasesSchema = z.object({
  filter: z
    .object({
      status: z.string().optional(),
      cuid: z.string().optional(),
      search: z.string().max(100, 'Search term must be less than 100 characters').optional(),
      unitPuid: z.string().optional(),
    })
    .optional(),
  pagination: z
    .object({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(10),
      order: z.string().optional(),
      sortBy: z.string().optional(),
    })
    .optional(),
  meta: z
    .object({
      includeFormattedData: z
        .union([z.boolean(), z.string().transform((val) => val === 'true')])
        .optional(),
    })
    .optional(),
});

// Signers recorded when a lease is activated manually
export const ManualSignerSchema = z.object({
  name: z.string().trim().min(1, 'Signer name is required').max(100),
  email: z.string().email('Invalid signer email format'),
  role: SignatureRoleEnum,
});

// Activate Lease Schema — sent as multipart/form-data alongside the 'signedDocument' file,
// so signedBy may arrive as a JSON string (validateRequest parses it) and blanks mean "not set"
export const ActivateLeaseSchema = z.object({
  signedDate: calendarDate('Signed date must be a valid date').refine(
    (date) => dayjs(date).startOf('day').valueOf() <= dayjs().endOf('day').valueOf(),
    { message: 'Signed date cannot be in the future' }
  ),
  moveInDate: optionalBlank(calendarDate('Move-in date must be a valid date')),
  notes: optionalBlank(z.string().trim().max(500, 'Notes must be at most 500 characters')),
  signedBy: z.array(ManualSignerSchema).max(20, 'Too many signers').optional(),
});

// Terminate Lease Schema
export const TerminateLeaseSchema = z
  .object({
    terminationDate: calendarDate('Termination date must be a valid date'),
    moveOutDate: calendarDate('Move-out date must be a valid date').optional(),
    terminationReason: z
      .string()
      .min(10, 'Termination reason must be at least 10 characters')
      .max(500, 'Termination reason must be at most 500 characters'),
    // Drives notice-period exemptions; terminationReason stays free text for the record
    reasonCode: z.nativeEnum(LeaseTerminationReasonCode).optional(),
    notes: z.string().max(1000, 'Notes must be at most 1000 characters').optional(),
  })
  .refine(
    (data) => {
      if (data.moveOutDate) {
        const termination = new Date(data.terminationDate);
        const moveOut = new Date(data.moveOutDate);
        return moveOut >= termination;
      }
      return true;
    },
    {
      message: 'Move-out date cannot be before termination date',
      path: ['moveOutDate'],
    }
  );

// Signature Action Schema — manual signing is recorded through the activate endpoint
export const SignatureActionSchema = z.object({
  action: SignatureActionEnum,
});

export const LeaseStatsQuerySchema = z.object({
  // the property's pid, resolved within the client
  pid: optionalBlank(shortUidString),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

// Lease Preview Schema - All fields optional since this is for preview only
export const LeasePreviewSchema = z.object({
  // Template Selection
  templateType: z
    .enum([
      'residential-single-family',
      'residential-apartment',
      'commercial-office',
      'commercial-retail',
      'short-term-rental',
    ])
    .optional(),
  leaseNumber: z.string().optional(),
  currentDate: z.string().optional(),
  jurisdiction: z.string().optional(),
  signedDate: z.string().optional(),
  landlordName: z.string().optional(),
  landlordAddress: z.string().optional(),
  landlordEmail: z.string().email('Invalid landlord email').optional().or(z.literal('')),
  landlordPhone: z.string().optional(),
  tenantName: z.string().optional(),
  tenantEmail: z.string().email('Invalid tenant email').optional().or(z.literal('')),
  tenantPhone: z.string().optional(),
  coTenants: z
    .array(
      z.object({
        name: z.string(),
        email: z.string().email('Invalid co-tenant email'),
        phone: z.string(),
        occupation: z.string().optional(),
      })
    )
    .optional(),
  propertyAddress: z.string().optional(),
  leaseType: z.string().optional(),
  startDate: z.union([z.string(), z.coerce.date()]).optional(),
  endDate: z.union([z.string(), z.coerce.date()]).optional(),
  rentAmount: z.number().min(0).optional(),
  securityDeposit: z.number().min(0).optional(),
  rentDueDay: z.number().int().min(1).max(31).optional(),
  currency: z.string().length(3).optional(),
  petPolicy: z
    .object({
      allowed: z.boolean(),
      maxPets: z.number().int().min(1).optional(),
      types: z.union([z.string(), z.array(z.string())]).optional(),
      deposit: z.number().min(0).optional(),
    })
    .optional(),
  renewalOptions: z
    .object({
      autoRenew: z.boolean(),
      renewalTermMonths: z.number().int().min(1).optional(),
      noticePeriodDays: z.number().int().min(1).optional(),
    })
    .optional(),
  legalTerms: z
    .object({
      html: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
  utilitiesIncluded: z.union([z.string(), z.array(z.string())]).optional(),

  signingMethod: z.enum(['electronic', 'manual', 'pending']).optional(),
  landlordSignatureUrl: z
    .string()
    .url('Invalid landlord signature URL')
    .optional()
    .or(z.literal('')),
  tenantSignatureUrl: z.string().url('Invalid tenant signature URL').optional().or(z.literal('')),
  requiresNotarization: z.boolean().optional(),
});

// Vacate Request Schema (tenant submits)
export const VacateRequestSchema = z.object({
  requestedMoveOutDate: calendarDate('Requested move-out date must be a valid date'),
  reason: z
    .string()
    .trim()
    .min(10, 'Reason must be at least 10 characters')
    .max(1000, 'Reason must be at most 1000 characters'),
});

// Vacate Request Decision Schema (PM approves/rejects)
export const VacateRequestDecisionSchema = z
  .object({
    approved: z.boolean(),
    adjustedMoveOutDate: calendarDate('Adjusted move-out date must be a valid date').optional(),
    rejectionReason: z
      .string()
      .trim()
      .min(10, 'Rejection reason must be at least 10 characters')
      .max(1000, 'Rejection reason must be at most 1000 characters')
      .optional(),
  })
  .refine(
    (data) => {
      if (!data.approved && !data.rejectionReason) {
        return false;
      }
      return true;
    },
    {
      message: 'Rejection reason is required when rejecting a vacate request',
      path: ['rejectionReason'],
    }
  );

export const GetLeaseByIdQuerySchema = z.object({
  include: z
    .union([
      z.enum(['payments', 'documents', 'activity', 'timeline', 'all']),
      z.array(z.enum(['payments', 'documents', 'activity', 'timeline', 'all'])),
      z
        .string()
        .transform((val) => val.split(',').map((item) => item.trim()))
        .pipe(z.array(z.enum(['payments', 'documents', 'activity', 'timeline', 'all']))),
    ])
    .optional(),
});

export const ApproveLeaseSchema = z.object({
  notes: z.string().max(1000, 'Notes must be at most 1000 characters').optional(),
});

export const RejectLeaseSchema = z.object({
  reason: z
    .string()
    .min(10, 'Rejection reason must be at least 10 characters')
    .max(1000, 'Rejection reason must be at most 1000 characters'),
});

// Renewal Request Schema (tenant submits)
export const RenewalRequestSchema = z.object({
  requestedTermMonths: z.number().int().min(1).max(60),
  message: z.string().trim().max(1000).optional(),
});

// Renewal Request Decision Schema (PM approves/rejects)
export const RenewalRequestDecisionSchema = z
  .object({
    approved: z.boolean(),
    rejectionReason: z
      .string()
      .trim()
      .min(10, 'Rejection reason must be at least 10 characters')
      .max(1000, 'Rejection reason must be at most 1000 characters')
      .optional(),
  })
  .refine(
    (data) => {
      if (!data.approved && (!data.rejectionReason || data.rejectionReason.length < 10)) {
        return false;
      }
      return true;
    },
    {
      message: 'Rejection reason is required when rejecting',
      path: ['rejectionReason'],
    }
  );
