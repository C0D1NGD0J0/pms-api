import { IUserRole } from '@shared/constants/roles.constants';
import { VendorServicesOffered } from '@interfaces/vendor.interface';
import { PaymentRecordStatus } from '@interfaces/payments.interface';
import { IPropertyFilterQuery, EmployeeDepartment } from '@interfaces/index';
import {
  MaintenanceRequestPriority,
  MaintenanceCategory,
} from '@interfaces/maintenanceRequest.interface';

export const httpStatusCodes = {
  OK: 200,
  CREATED: 201,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  RATE_LIMITER: 429,
  UNPROCESSABLE: 422,
  NOT_IMPLEMENTED: 501,
  EXPIRED_AUTH_TOKEN: 419,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL_SERVER_ERROR: 500,
};

export const JWT_KEY_NAMES = {
  ACCESS_TOKEN: 'accessToken',
  REFRESH_TOKEN: 'refreshToken',
};

export const SLUGIFY_CONFIG = { lower: true, strict: true, replacement: '_', trim: true };
export const EMPLOYEE_ROLE = 'employee';

/**
 * Days a new account has to verify before adding properties and inviting users is blocked
 * (requireVerification). Payments, payouts, leases, inspections, expenses and reports need a
 * verified account from day one (requireVerifiedClient).
 */
export const VERIFICATION_GRACE_DAYS = 3;

/** Our own inbox for user feedback and platform alerts (failed cron jobs). */
export const PLATFORM_ALERT_EMAIL = 'support@propertydesk.live';

/** Redis key the worker updates after every successful cron job; read by /healthcheck/worker. */
export const CRON_HEARTBEAT_KEY = 'cron:last-success-at';
/** The 15-minute guest-pass job keeps the heartbeat fresh, so an hour without one means cron is stuck or down. */
export const CRON_HEARTBEAT_MAX_AGE_MS = 60 * 60 * 1000;

export const EMAIL_TEMPLATES = {
  PASSWORD_RESET: 'password-reset',
  FORGOT_PASSWORD: 'forgot-password',
  ACCOUNT_ACTIVATION: 'account-activation',
};

export const QUEUE_NAMES = {
  SMS_QUEUE: 'smsQueue',
  USER_QUEUE: 'userQueue',
  CRON_QUEUE: 'cronQueue',
  MEDIA_QUEUE: 'mediaQueue',
  EMAIL_QUEUE: 'emailQueue',
  REPORT_QUEUE: 'reportQueue',
  PAYMENT_QUEUE: 'paymentQueue',
  PROPERTY_QUEUE: 'propertyQueue',
  EVENT_BUS_QUEUE: 'eventBusQueue',
  INVITATION_QUEUE: 'invitationQueue',
  PROPERTY_UNIT_QUEUE: 'propertyUnitQueue',
  PDF_GENERATION_QUEUE: 'pdfGenerationQueue',
  ACCOUNT_ACTIVATION_QUEUE: 'accountActivationQueue',
  LEASE_SIGNATURE_REQUEST_QUEUE: 'leaseSignatureRequestQueue',
};

export const JOB_NAME = {
  CSV_IMPORT_JOB: 'csv_import',
  INVITATION_JOB: 'invitationJob',
  MEDIA_UPLOAD_JOB: 'mediaUploadJob',
  CSV_VALIDATION_JOB: 'csv_validation',
  MEDIA_REMOVAL_JOB: 'mediaRemovalJob',
  MEDIA_SCAN_JOB: 'mediaScanJob',
  PDF_GENERATION_JOB: 'pdfGenerationJob',
  REQUEST_SIGNATURE: 'request_signature',
  STORE_SIGNED_DOCUMENT: 'store_signed_document',
  PROPERTY_UPDATE_JOB: 'propertyUpdateJob',
  PROPERTY_DELETE_JOB: 'propertyDeleteJob',
  PROPERTY_CREATE_JOB: 'propertyCreateJob',
  UNIT_BATCH_CREATION_JOB: 'unitBatchCreation',
  ACCOUNT_ACTIVATION_JOB: 'accountActivationJob',
  INVITATION_REMINDER_JOB: 'invitationReminderJob',
  INVITATION_CSV_IMPORT_JOB: 'invitation_csv_import',
  INVITATION_CSV_VALIDATION_JOB: 'invitation_csv_validation',
  LEASE_ENDING_SOON_JOB: 'leaseEndingSoonJob',
  LEASE_ADMIN_UPDATED_JOB: 'leaseAdminUpdatedJob',
  CREATE_RENT_INVOICE_JOB: 'createRentInvoiceJob',
  RETRY_FAILED_INVOICE_JOB: 'retryFailedInvoiceJob',
  PAYMENT_REQUEST_EMAIL_JOB: 'paymentRequestEmailJob',
  CANCEL_PAYMENT_JOB: 'cancelPaymentJob',
  PAYSTACK_WEBHOOK_JOB: 'paystackWebhookJob',
  ACCOUNT_DISCONNECTED_JOB: 'accountDisconnectedJob',
  VENDOR_TEAM_DISCONNECT_JOB: 'vendorTeamDisconnectJob',
  GENERATE_REPORT_JOB: 'generateReportJob',
};

export const defaultPagination: IPropertyFilterQuery = {
  pagination: {
    page: 1,
    limit: 10,
    sortBy: 'createdAt',
    sort: {
      createdAt: -1,
    },
    skip: 0,
  },
  filters: null,
};

/**
 * Departments allowed to create properties (with approval required)
 */
export const PROPERTY_CREATION_ALLOWED_DEPARTMENTS: EmployeeDepartment[] = [
  EmployeeDepartment.OPERATIONS,
  EmployeeDepartment.MANAGEMENT,
];

/**
 * Roles that can approve/reject properties immediately
 */
export const PROPERTY_APPROVAL_ROLES = [IUserRole.SUPER_ADMIN, IUserRole.ADMIN, IUserRole.MANAGER];

/**
 * Roles that can verify property ownership
 */
export const PROPERTY_VERIFICATION_ROLES = [
  IUserRole.SUPER_ADMIN,
  IUserRole.ADMIN,
  IUserRole.MANAGER,
];

/**
 * Roles that require approval for property creation
 */
export const PROPERTY_STAFF_ROLES = [IUserRole.STAFF];

/**
 * Property fields staff can change without approval. Top-level keys: everything else a
 * staff edit touches (name, type, address, fees, statuses, manager, owner…) waits for a manager.
 */
export const OPERATIONAL_PROPERTY_FIELDS = [
  'description',
  'notes',
  'images',
  'documents',
  'utilities',
  'interiorAmenities',
  'communityAmenities',
  'specifications',
  'yearBuilt',
];

export const MAX_ASSIGNED_STAFF = 10;

/**
 * Unit fields that require approval when modified (high-impact changes)
 */
export const HIGH_IMPACT_UNIT_FIELDS = [
  'fees.rentAmount',
  'fees.securityDeposit',
  'status',
  'unitNumber',
  'specifications.bedrooms',
  'specifications.bathrooms',
  'specifications.totalArea',
  'currentLease',
  'floor', // if changing floor affects rent
  'unitType',
  'fees.currency',
  'specifications.maxOccupants',
  'isActive', // takes the unit on/off the market, like status
  'managedBy',
];

/**
 * Unit floor range. Negative floors are basements (B1 = -1), 0 is the ground floor.
 * The lower bound matches the pms-ui unit form.
 */
export const UNIT_FLOOR_RANGE = { min: -4, max: 100 } as const;

/**
 * Unit fields that can be modified without approval (operational changes)
 */
export const OPERATIONAL_UNIT_FIELDS = [
  'notes',
  'description',
  'documents',
  'media.photos',
  'amenities',
  'utilities',
  'deletedAt',
  'lastModifiedBy',
];

/**
 * Lease fields that require approval when modified (high-impact changes)
 */
export const HIGH_IMPACT_LEASE_FIELDS = [
  'fees',
  'duration',
  'status',
  'type',
  'tenantId',
  'property',
];

/**
 * Lease fields that can be modified without approval (operational changes)
 */
export const OPERATIONAL_LEASE_FIELDS = [
  'internalNotes',
  'petPolicy',
  'utilitiesIncluded',
  'legalTerms',
  'renewalOptions',
  'coTenants',
];

/**
 * Immutable lease fields that cannot be changed after creation (top-level only)
 */
export const IMMUTABLE_LEASE_FIELDS = [
  'tenantId',
  'cuid',
  'luid',
  'leaseNumber',
  'createdAt',
  'createdBy',
  'tenantInfo',
];

/**
 * Lease fields owned by the lifecycle endpoints (activate, send for signature, approve,
 * terminate, renew, signing webhooks) — never writable through the generic lease update,
 * whatever the lease status, so those flows' checks and side effects can't be skipped.
 */
export const LIFECYCLE_MANAGED_LEASE_FIELDS = [
  'status',
  'approvalStatus',
  'approvalDetails',
  'pendingChanges',
  'eSignature',
  'signatures',
  'signedDate',
  'previousLeaseId',
  'renewalRequest',
  'vacateRequest',
  'terminationReason',
  'leaseDocuments',
  'deletedAt',
  'deletedBy',
];

/**
 * Fields that when modified invalidate existing signatures (top-level only)
 */
export const SIGNATURE_INVALIDATING_LEASE_FIELDS = ['fees', 'duration', 'petPolicy', 'type'];

/**
 * Editable fields by lease status (top-level only)
 * Note: If a field is in the list, the ENTIRE field object can be updated
 */
export const EDITABLE_FIELDS_BY_LEASE_STATUS: Record<string, string[]> = {
  draft: ['*'], // All fields editable in draft
  pending_signature: ['internalNotes'],
  active: [
    'internalNotes',
    'renewalOptions',
    'petPolicy',
    'utilitiesIncluded',
    'documents',
    'additionalTerms',
  ],
  expired: ['internalNotes'], // Super-admin only
  terminated: ['internalNotes'], // Super-admin only
  cancelled: ['internalNotes'], // Super-admin only
};

/**
 * Property fields that become immutable once ANY non-draft lease exists for the property.
 * These define the physical identity of the property and cannot change while a tenant
 * relationship is or has been active.
 */
export const IMMUTABLE_PROPERTY_FIELDS_WITH_LEASE_HISTORY = ['address', 'propertyType'] as const;

/**
 * Property unit fields that become immutable once the unit has or has had any non-draft lease.
 * These are structural identity fields that must remain stable for legal records.
 */
export const IMMUTABLE_UNIT_FIELDS_WITH_LEASE_HISTORY = [
  'unitNumber',
  'floor',
  'unitType',
  'propertyId',
] as const;

/**
 * Payment statuses that indicate a finalized (terminal) payment — core financial fields are frozen.
 */
export const TERMINAL_PAYMENT_STATUSES = ['paid', 'refunded', 'cancelled', 'failed'] as const;

/**
 * Core payment fields that cannot be changed once a payment reaches a terminal status.
 */
export const IMMUTABLE_PAYMENT_FIELDS_WHEN_TERMINAL = [
  'baseAmount',
  'processingFee',
  'lease',
  'tenant',
  'cuid',
] as const;

/**
 * Line item added to an auto-debit charge when the lease passes the bank fee on to the tenant
 * (lease.fees.processingFeePayer = 'tenant').
 */
export const TENANT_PROCESSING_FEE_LINE = 'Processing fee';

/**
 * Maintenance request statuses that "close" the request and trigger field locking.
 */
export const CLOSED_MAINTENANCE_REQUEST_STATUSES = ['completed', 'cancelled'] as const;

/**
 * Maintenance request fields frozen once the request is completed or cancelled.
 */
export const IMMUTABLE_MAINTENANCE_REQUEST_FIELDS_WHEN_CLOSED = [
  'title',
  'description',
  'propertyId',
  'unitId',
  'requestType',
  'priority',
] as const;

/**
 * Account (client) fields only callers holding client:update (super-admin and above) may send to
 * PATCH /clients/:cuid. Callers with client:settings only (admin) get a 403 if any are present.
 * Dot-notation paths into the update payload.
 */
export const SUPER_ADMIN_ONLY_CLIENT_FIELDS = [
  'companyProfile.legalEntityName',
  'companyProfile.registrationNumber',
  'companyProfile.companyAddress',
  'settings.defaultCurrency',
  'settings.vendorPayoutMode',
  'settings.requireDepositRefundApproval',
  'dataProcessingConsent',
] as const;

/**
 * ISO-2 country codes supported by Stripe Connect.
 * Users signing up from countries not in this list will be blocked at signup
 * until an alternative payment provider (e.g. Paystack) is integrated.
 * Source: https://stripe.com/global (last updated 2026-03)
 */
export const STRIPE_SUPPORTED_COUNTRY_CODES: string[] = [
  'AU',
  'AT',
  'BE',
  'BR',
  'BG',
  'CA',
  'HR',
  'CY',
  'CZ',
  'DK',
  'EE',
  'FI',
  'FR',
  'DE',
  'GI',
  'GR',
  'HK',
  'HU',
  'IN',
  'ID',
  'IE',
  'IT',
  'JP',
  'LV',
  'LI',
  'LT',
  'LU',
  'MY',
  'MT',
  'MX',
  'NL',
  'NZ',
  'NO',
  'PL',
  'PT',
  'RO',
  'SG',
  'SK',
  'SI',
  'ES',
  'SE',
  'CH',
  'TH',
  'AE',
  'GB',
  'US',
  'TW',
];

/**
 * Constants for lease thresholds and configuration
 */
export const LEASE_CONSTANTS = {
  EXPIRY_THRESHOLDS: [
    { days: 30, name: '30_day_notice' },
    { days: 14, name: '14_day_notice' },
    { days: 7, name: '7_day_notice' },
  ],
  GRACE_PERIOD_DAYS: 3,
  // How long after an expired/terminated lease ends a move-out inspection can still be scheduled
  MOVE_OUT_WINDOW_AFTER_END_DAYS: 30,
  DEFAULT_RENEWAL_DAYS_BEFORE_EXPIRY: 30,
  DEFAULT_SEND_FOR_SIGNATURE_DAYS: 14,
  MINIMUM_ACTIVE_DURATION_DAYS: 30,
} as const;

export const SEARCH_CONSTANTS = {
  GLOBAL_LIMIT_PER_TYPE: 5,
  MIN_TERM_LENGTH: 2,
  MAX_TERM_LENGTH: 100,
} as const;

/**
 * Maps maintenance request categories to vendor servicesOffered boolean keys.
 * Used by the vendor suggestion scoring algorithm to filter qualified vendors.
 */
export const CATEGORY_TO_VENDOR_SERVICE: Record<MaintenanceCategory, keyof VendorServicesOffered> =
  {
    [MaintenanceCategory.PLUMBING]: 'plumbing',
    [MaintenanceCategory.ELECTRICAL]: 'electrical',
    [MaintenanceCategory.HVAC]: 'hvac',
    [MaintenanceCategory.APPLIANCE]: 'applianceRepair',
    [MaintenanceCategory.STRUCTURAL]: 'carpentry',
    [MaintenanceCategory.COSMETIC]: 'painting',
    [MaintenanceCategory.PEST_CONTROL]: 'pestControl',
    [MaintenanceCategory.LANDSCAPING]: 'landscaping',
    [MaintenanceCategory.GENERAL]: 'maintenance',
    [MaintenanceCategory.OTHER]: 'other',
  };

/**
 * Days a vendor has, counted from assignment, to complete a job of each priority. Jobs
 * completed within it count towards the vendor's on-time rate.
 */
export const MAINTENANCE_ON_TIME_TARGET_DAYS: Record<MaintenanceRequestPriority, number> = {
  [MaintenanceRequestPriority.URGENT]: 1,
  [MaintenanceRequestPriority.HIGH]: 3,
  [MaintenanceRequestPriority.MEDIUM]: 7,
  [MaintenanceRequestPriority.LOW]: 14,
};

/** How long a tenant's proof of payment pauses overdue marking and late fees while it's checked. */
export const PROOF_REVIEW_GRACE_HOURS = 72;

export const MAX_CHARGE_ATTEMPTS = 2;

/** Statuses a charge can be paid or auto-charged from (card checkout, saved card, auto-charge cron). */
export const CHARGEABLE_STATUSES = [PaymentRecordStatus.PENDING, PaymentRecordStatus.OVERDUE];

export const WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

export type Weekday = (typeof WEEKDAYS)[number];

/**
 * Landlord payout accounts in these countries are created under Stripe's full terms of service,
 * which instant payouts require. Other countries stay on recipient terms (weekly payouts only).
 * Stripe can't change an account's terms after creation.
 */
export const INSTANT_PAYOUT_COUNTRIES = ['US', 'CA'] as const;

/** Stripe's maximum for a single instant payout, in cents, per payout currency */
export const INSTANT_PAYOUT_MAX_CENTS: Record<string, number> = {
  usd: 999900,
  cad: 999900,
};

/** Kinds of PDF rendered by the pdf queue; PdfWorker sends each to the service that renders it. */
export const PDF_RESOURCE = {
  LEASE: 'lease',
  PAYMENT_INVOICE: 'payment-invoice',
  PAYMENT_RECEIPT: 'payment-receipt',
  INSPECTION_REPORT: 'inspection-report',
} as const;

/**
 * S3 key prefixes for files the app writes itself. CSV_IMPORTS is a hand-off between the API
 * and the worker; an S3 lifecycle rule on that prefix only expires leftovers after 1 day.
 */
export const S3_PREFIXES = {
  CSV_IMPORTS: 'csv-imports',
  PAYMENT_RECEIPT: 'payment-receipt',
  INSPECTION_REPORT: 'inspection',
} as const;

/** Actions on the SSE 'resource-event' refetch signals sent when a generated document changes. */
export const DOCUMENT_EVENT_ACTIONS = {
  INVOICE_ATTACHED: 'document-attached',
  INVOICE_FAILED: 'document-failed',
  REPORT_READY: 'report-ready',
  REPORT_FAILED: 'report-failed',
} as const;

/**
 * Anthropic list prices in USD per million tokens, keyed by model ID without the date suffix.
 * Source: platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-10).
 * Haiku 5.5 uses its price for prompts up to 100K tokens; our prompts stay well below that.
 */
export const AI_MODEL_PRICING_PER_MTOK: Record<string, { input: number; output: number }> = {
  'claude-haiku-4-5': { input: 1, output: 5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-opus-4-5': { input: 5, output: 25 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-5-5': { input: 4, output: 20 },
};

/** Used for a model missing from the table above, so the budget errs on the high side. */
export const AI_UNKNOWN_MODEL_PRICING_PER_MTOK = { input: 5, output: 25 };

// Phone verification codes (paid Twilio Verify sends) per user per rolling 24 hours
export const OTP_DAILY_LIMIT_PER_USER = 5;

// Signups not activated within this many days are removed by the nightly cleanup job
export const UNACTIVATED_SIGNUP_DAYS = 7;
// Most signups the cleanup job removes in one night
export const UNACTIVATED_SIGNUP_BATCH_SIZE = 500;
