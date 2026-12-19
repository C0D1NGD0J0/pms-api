import { Job } from 'bull';

import { UploadResult } from './utils.interface';
import { InspectionType } from './inspection.interface';
import { ResourceInfo, MailType } from './utils.interface';
import {
  LeaseESignatureRequestedPayload,
  LeaseESignatureCompletedPayload,
  LeaseESignatureDeclinedPayload,
  LeaseESignatureFailedPayload,
  LeaseESignatureSentPayload,
  LeaseTerminatedPayload,
} from './lease.interface';

export enum EventTypes {
  VENDOR_PAYOUT_BANK_ACCOUNT_CHANGED = 'payout:vendor-bank-account-changed',
  MAINTENANCE_WORK_ORDER_SUBMITTED = 'maintenance:work_order:submitted',
  MAINTENANCE_VENDOR_PAYOUT_FAILED = 'maintenance:vendor:payout-failed',
  MAINTENANCE_WORK_ORDER_APPROVED = 'maintenance:work_order:approved',
  MAINTENANCE_WORK_ORDER_REJECTED = 'maintenance:work_order:rejected',
  PAYMENT_DISPUTE_REVERSAL_FAILED = 'payment:dispute:reversal:failed',
  MAINTENANCE_AI_TRIAGE_COMPLETED = 'maintenance:ai:triage:completed',
  LEASE_RENEWAL_REQUEST_APPROVED = 'lease:renewal:request:approved',
  LEASE_RENEWAL_REQUEST_REJECTED = 'lease:renewal:request:rejected',
  PAYMENT_METHOD_SETUP_COMPLETED = 'payment:method:setup:completed',
  MAINTENANCE_FEEDBACK_SUBMITTED = 'maintenance:feedback:submitted',
  MAINTENANCE_REQUEST_WORK_DONE = 'maintenance:request:work_done',
  MAINTENANCE_REQUEST_COMPLETED = 'maintenance:request:completed',
  MAINTENANCE_REQUEST_CANCELLED = 'maintenance:request:cancelled',
  MAINTENANCE_INVOICE_SUBMITTED = 'maintenance:invoice:submitted',
  SUBSCRIPTION_RENEWAL_UPCOMING = 'subscription:renewal:upcoming',
  MAINTENANCE_REQUEST_ASSIGNED = 'maintenance:request:assigned',
  MAINTENANCE_REQUEST_ACCEPTED = 'maintenance:request:accepted',
  MAINTENANCE_REQUEST_DECLINED = 'maintenance:request:declined',
  MAINTENANCE_INVOICE_APPROVED = 'maintenance:invoice:approved',
  MAINTENANCE_INVOICE_REJECTED = 'maintenance:invoice:rejected',
  MAINTENANCE_AUTO_VENDOR_PAID = 'maintenance:auto:vendor:paid',
  MAINTENANCE_REQUEST_CREATED = 'maintenance:request:created',
  MAINTENANCE_REQUEST_UPDATED = 'maintenance:request:updated',
  MAINTENANCE_FUNDS_AVAILABLE = 'maintenance:funds:available',
  PAYOUT_BANK_ACCOUNT_CHANGED = 'payout:bank-account-changed',
  PAD_PRE_DEBIT_NOTIFICATION = 'pad:pre:debit:notification',
  LEASE_ESIGNATURE_REQUESTED = 'lease:esignature:requested',
  LEASE_ESIGNATURE_COMPLETED = 'lease:esignature:completed',
  PAYMENT_PROCESSOR_VERIFIED = 'payment:processor:verified',
  MAINTENANCE_CHARGE_CREATED = 'maintenance:charge:created',
  MAINTENANCE_CHARGE_SKIPPED = 'maintenance:charge:skipped',
  PAYMENT_RETRIED_WITH_CARD = 'payment:retried:with:card',
  LEASE_ESIGNATURE_DECLINED = 'lease:esignature:declined',
  ACCOUNT_CLOSURE_INITIATED = 'account:closure:initiated',
  VACATE_REQUEST_SUBMITTED = 'vacate:request:submitted',
  MAINTENANCE_CHARGE_PAID = 'maintenance:charge:paid',
  PAYMENT_REQUEST_CREATED = 'payment:request:created',
  PAYMENT_DISPUTE_CREATED = 'payment:dispute:created',
  LEASE_ESIGNATURE_FAILED = 'lease:esignature:failed',
  LEASE_RENEWAL_REQUESTED = 'lease:renewal:requested',
  MAINTENANCE_VENDOR_PAID = 'maintenance:vendor:paid',
  VACATE_REQUEST_APPROVED = 'vacate:request:approved',
  VACATE_REQUEST_REJECTED = 'vacate:request:rejected',
  GUEST_PASS_ACKNOWLEDGED = 'guestPass:acknowledged',
  INSPECTION_AI_ANALYZED = 'inspection:ai:analyzed',
  PAYMENT_PROOF_REJECTED = 'payment:proof:rejected',
  RENT_PAYMENT_REMINDER = 'rent:payment:reminder',
  DEPOSIT_REFUND_FAILED = 'deposit:refund:failed',
  PAYMENT_REFUND_FAILED = 'payment:refund:failed',
  PAD_MANDATE_CONFIRMED = 'pad:mandate:confirmed',
  USER_SIGNUP_INITIATED = 'user:signup:initiated',
  LEASE_ESIGNATURE_SENT = 'lease:esignature:sent',
  PDF_GENERATION_FAILED = 'pdf:generation:failed',
  PAYMENT_NEEDS_REVIEW = 'payment:needs:review',
  PAYMENT_DISPUTE_LOST = 'payment:dispute:lost',
  INSPECTION_SCHEDULED = 'inspection:scheduled',
  INSPECTION_SUBMITTED = 'inspection:submitted',
  INSPECTION_CANCELLED = 'inspection:cancelled',
  GUEST_PASS_VALIDATED = 'guestPass:validated',
  PAD_DEBIT_INITIATED = 'pad:debit:initiated',
  INSPECTION_REMINDER = 'inspection:reminder',
  INSPECTION_REJECTED = 'inspection:rejected',
  PAYMENT_DISPUTE_WON = 'payment:dispute:won',
  INVITATION_ACCEPTED = 'invitation:accepted',
  DELETE_REMOTE_ASSET = 'delete:remote:asset',
  UNIT_STATUS_CHANGED = 'unit:status:changed',
  INSPECTION_REVIEWED = 'inspection:reviewed',
  INSPECTION_APPROVED = 'inspection:approved',
  INSPECTION_DISPUTED = 'inspection:disputed',
  INVITATION_EXPIRED = 'invitation:expired',
  INVITATION_REVOKED = 'invitation:revoked',
  DELETE_LOCAL_ASSET = 'delete:local:asset',
  UNIT_BATCH_CREATED = 'unit:batch:created',
  GUEST_PASS_CREATED = 'guestPass:created',
  GUEST_PASS_EXPIRED = 'guestPass:expired',
  GUEST_PASS_REVOKED = 'guestPass:revoked',
  PAYMENT_SUCCEEDED = 'payment:succeeded',
  USER_DISCONNECTED = 'user:disconnected',
  PAYMENT_CANCELLED = 'payment:cancelled',
  INVOICE_GENERATED = 'invoice:generated',
  PAYMENT_REFUNDED = 'payment:refunded',
  LEASE_TERMINATED = 'lease:terminated',
  PROPERTY_CREATED = 'property:created',
  UPLOAD_COMPLETED = 'upload:completed',
  EXPENSE_CREATED = 'expense:created',
  EXPENSE_UPDATED = 'expense:updated',
  EXPENSE_DELETED = 'expense:deleted',
  INVITATION_SENT = 'invitation:sent',
  UNIT_UNARCHIVED = 'unit:unarchived',
  PAYMENT_OVERDUE = 'payment:overdue',
  INVOICE_OVERDUE = 'invoice:overdue',
  PLAN_DOWNGRADED = 'plan:downgraded',
  PAYMENT_FAILED = 'payment:failed',
  LEASE_EXPIRED = 'lease:expired',
  USER_ARCHIVED = 'user:archived',
  PDF_GENERATED = 'pdf:generated',
  LEASE_RENEWED = 'lease:renewed',
  UNIT_ARCHIVED = 'unit:archived',
  UPLOAD_FAILED = 'upload:failed',
  PAYOUT_FAILED = 'payout:failed',
  EMAIL_FAILED = 'email:failed',

  UNIT_CREATED = 'unit:created',

  UNIT_UPDATED = 'unit:updated',
  PAYOUT_PAID = 'payout:paid',
  EMAIL_SENT = 'email:sent',
}

export type EventPayloadMap = {
  [EventTypes.LEASE_ESIGNATURE_REQUESTED]: LeaseESignatureRequestedPayload;
  [EventTypes.LEASE_ESIGNATURE_SENT]: LeaseESignatureSentPayload;
  [EventTypes.LEASE_ESIGNATURE_FAILED]: LeaseESignatureFailedPayload;
  [EventTypes.LEASE_ESIGNATURE_COMPLETED]: LeaseESignatureCompletedPayload;
  [EventTypes.LEASE_ESIGNATURE_DECLINED]: LeaseESignatureDeclinedPayload;
  [EventTypes.VACATE_REQUEST_SUBMITTED]: VacateRequestEventPayload;
  [EventTypes.VACATE_REQUEST_APPROVED]: VacateRequestDecisionPayload;
  [EventTypes.VACATE_REQUEST_REJECTED]: VacateRequestDecisionPayload;
  [EventTypes.LEASE_TERMINATED]: LeaseTerminatedPayload;
  [EventTypes.LEASE_EXPIRED]: LeaseExpiredPayload;
  [EventTypes.DELETE_LOCAL_ASSET]: DeleteLocalAssetPayload;
  [EventTypes.DELETE_REMOTE_ASSET]: DeleteRemoteAssetPayload;
  [EventTypes.EMAIL_FAILED]: EmailFailedPayload;
  [EventTypes.EMAIL_SENT]: EmailSentPayload;
  [EventTypes.PDF_GENERATED]: PdfGeneratedPayload;
  [EventTypes.PDF_GENERATION_FAILED]: PdfGenerationFailedPayload;
  [EventTypes.PROPERTY_CREATED]: PropertyCreatedPayload;
  [EventTypes.UNIT_ARCHIVED]: UnitChangedPayload;
  [EventTypes.UNIT_BATCH_CREATED]: UnitBatchChangedPayload;
  [EventTypes.UNIT_CREATED]: UnitChangedPayload;
  [EventTypes.UNIT_STATUS_CHANGED]: UnitChangedPayload;
  [EventTypes.UNIT_UNARCHIVED]: UnitChangedPayload;
  [EventTypes.UNIT_UPDATED]: UnitChangedPayload;
  [EventTypes.UPLOAD_COMPLETED]: UploadCompletedPayload;
  [EventTypes.UPLOAD_FAILED]: UploadFailedPayload;
  [EventTypes.LEASE_RENEWED]: LeaseRenewedPayload;
  [EventTypes.USER_SIGNUP_INITIATED]: UserSignupInitiatedPayload;
  [EventTypes.INVITATION_SENT]: InvitationEventPayload;
  [EventTypes.INVITATION_ACCEPTED]: InvitationEventPayload;
  [EventTypes.INVITATION_EXPIRED]: InvitationEventPayload;
  [EventTypes.INVITATION_REVOKED]: InvitationEventPayload;
  [EventTypes.USER_ARCHIVED]: UserArchivePayload;
  [EventTypes.USER_DISCONNECTED]: UserDisconnectedPayload;
  [EventTypes.MAINTENANCE_AI_TRIAGE_COMPLETED]: MaintenanceAITriageCompletedPayload;
  [EventTypes.MAINTENANCE_FEEDBACK_SUBMITTED]: MaintenanceFeedbackSubmittedPayload;
  [EventTypes.MAINTENANCE_REQUEST_CREATED]: MaintenanceRequestCreatedPayload;
  [EventTypes.MAINTENANCE_REQUEST_ASSIGNED]: MaintenanceRequestAssignedPayload;
  [EventTypes.MAINTENANCE_REQUEST_ACCEPTED]: MaintenanceRequestAcceptedPayload;
  [EventTypes.MAINTENANCE_REQUEST_DECLINED]: MaintenanceRequestDeclinedPayload;
  [EventTypes.MAINTENANCE_REQUEST_UPDATED]: MaintenanceRequestUpdatedPayload;
  [EventTypes.MAINTENANCE_REQUEST_WORK_DONE]: MaintenanceRequestWorkDonePayload;
  [EventTypes.MAINTENANCE_REQUEST_COMPLETED]: MaintenanceRequestCompletedPayload;
  [EventTypes.MAINTENANCE_REQUEST_CANCELLED]: MaintenanceRequestCancelledPayload;
  [EventTypes.MAINTENANCE_INVOICE_SUBMITTED]: MaintenanceInvoiceSubmittedPayload;
  [EventTypes.MAINTENANCE_INVOICE_APPROVED]: MaintenanceInvoiceApprovedPayload;
  [EventTypes.MAINTENANCE_INVOICE_REJECTED]: MaintenanceInvoiceRejectedPayload;
  [EventTypes.MAINTENANCE_WORK_ORDER_SUBMITTED]: MaintenanceWorkOrderSubmittedPayload;
  [EventTypes.MAINTENANCE_WORK_ORDER_APPROVED]: MaintenanceWorkOrderApprovedPayload;
  [EventTypes.MAINTENANCE_WORK_ORDER_REJECTED]: MaintenanceWorkOrderRejectedPayload;
  [EventTypes.LEASE_RENEWAL_REQUESTED]: LeaseRenewalRequestedPayload;
  [EventTypes.LEASE_RENEWAL_REQUEST_APPROVED]: LeaseRenewalRequestDecisionPayload;
  [EventTypes.LEASE_RENEWAL_REQUEST_REJECTED]: LeaseRenewalRequestDecisionPayload;
  [EventTypes.PAYMENT_PROCESSOR_VERIFIED]: PaymentProcessorVerifiedPayload;
  [EventTypes.PAYMENT_DISPUTE_CREATED]: PaymentDisputeCreatedPayload;
  [EventTypes.PAYMENT_DISPUTE_WON]: PaymentDisputeWonPayload;
  [EventTypes.PAYMENT_DISPUTE_LOST]: PaymentDisputeLostPayload;
  [EventTypes.PAYMENT_DISPUTE_REVERSAL_FAILED]: PaymentDisputeReversalFailedPayload;
  [EventTypes.PAYMENT_SUCCEEDED]: PaymentSucceededPayload;
  [EventTypes.PAYMENT_FAILED]: PaymentFailedPayload;
  [EventTypes.PAYMENT_REFUNDED]: PaymentRefundedPayload;
  [EventTypes.PAYMENT_OVERDUE]: PaymentOverduePayload;
  [EventTypes.EXPENSE_CREATED]: ExpenseEventPayload;
  [EventTypes.EXPENSE_UPDATED]: ExpenseEventPayload;
  [EventTypes.EXPENSE_DELETED]: ExpenseEventPayload;
  [EventTypes.PAYMENT_METHOD_SETUP_COMPLETED]: PaymentMethodSetupCompletedPayload;
  [EventTypes.PAD_MANDATE_CONFIRMED]: PadMandateConfirmedPayload;
  [EventTypes.PAD_PRE_DEBIT_NOTIFICATION]: PadPreDebitNotificationPayload;
  [EventTypes.RENT_PAYMENT_REMINDER]: RentPaymentReminderPayload;
  [EventTypes.PAD_DEBIT_INITIATED]: PadDebitInitiatedPayload;
  [EventTypes.PAYMENT_RETRIED_WITH_CARD]: PaymentRetriedWithCardPayload;
  [EventTypes.DEPOSIT_REFUND_FAILED]: DepositRefundFailedPayload;
  [EventTypes.PAYMENT_REFUND_FAILED]: PaymentRefundFailedPayload;
  [EventTypes.PAYMENT_PROOF_REJECTED]: PaymentProofRejectedPayload;
  [EventTypes.PAYMENT_NEEDS_REVIEW]: PaymentNeedsReviewPayload;
  [EventTypes.PAYMENT_REQUEST_CREATED]: PaymentRequestCreatedPayload;
  [EventTypes.PAYMENT_CANCELLED]: PaymentCancelledPayload;
  [EventTypes.MAINTENANCE_CHARGE_CREATED]: MaintenanceChargeCreatedPayload;
  [EventTypes.MAINTENANCE_CHARGE_SKIPPED]: MaintenanceChargeSkippedPayload;
  [EventTypes.MAINTENANCE_CHARGE_PAID]: MaintenanceChargePaidPayload;
  [EventTypes.MAINTENANCE_AUTO_VENDOR_PAID]: MaintenanceAutoVendorPaidPayload;
  [EventTypes.MAINTENANCE_VENDOR_PAID]: MaintenanceVendorPaidPayload;
  [EventTypes.MAINTENANCE_VENDOR_PAYOUT_FAILED]: MaintenanceVendorPayoutFailedPayload;
  [EventTypes.MAINTENANCE_FUNDS_AVAILABLE]: MaintenanceFundsAvailablePayload;
  [EventTypes.INVOICE_GENERATED]: InvoiceGeneratedPayload;
  [EventTypes.PAYOUT_FAILED]: PayoutFailedPayload;
  [EventTypes.PAYOUT_PAID]: PayoutPaidPayload;
  [EventTypes.PAYOUT_BANK_ACCOUNT_CHANGED]: PayoutBankAccountChangedPayload;
  [EventTypes.VENDOR_PAYOUT_BANK_ACCOUNT_CHANGED]: VendorPayoutBankAccountChangedPayload;
  [EventTypes.INVOICE_OVERDUE]: InvoiceOverduePayload;
  [EventTypes.GUEST_PASS_CREATED]: GuestPassCreatedPayload;
  [EventTypes.GUEST_PASS_VALIDATED]: GuestPassValidatedPayload;
  [EventTypes.GUEST_PASS_EXPIRED]: GuestPassExpiredPayload;
  [EventTypes.GUEST_PASS_REVOKED]: GuestPassRevokedPayload;
  [EventTypes.GUEST_PASS_ACKNOWLEDGED]: GuestPassAcknowledgedPayload;
  [EventTypes.SUBSCRIPTION_RENEWAL_UPCOMING]: SubscriptionRenewalUpcomingPayload;
  [EventTypes.PLAN_DOWNGRADED]: PlanDowngradedPayload;
  [EventTypes.INSPECTION_SCHEDULED]: InspectionScheduledPayload;
  [EventTypes.INSPECTION_REMINDER]: InspectionReminderPayload;
  [EventTypes.INSPECTION_SUBMITTED]: InspectionSubmittedPayload;
  [EventTypes.INSPECTION_REVIEWED]: InspectionReviewedPayload;
  [EventTypes.INSPECTION_APPROVED]: InspectionApprovedPayload;
  [EventTypes.INSPECTION_AI_ANALYZED]: InspectionAIAnalyzedPayload;
  [EventTypes.INSPECTION_DISPUTED]: InspectionDisputedPayload;
  [EventTypes.INSPECTION_CANCELLED]: InspectionCancelledPayload;
  [EventTypes.INSPECTION_REJECTED]: InspectionRejectedPayload;
  [EventTypes.ACCOUNT_CLOSURE_INITIATED]: AccountClosureInitiatedPayload;
};

export interface MaintenanceInvoiceApprovedPayload {
  invoiceLineItems?: { description: string; amountInCents: number }[];
  tenantChargeTotalInCents?: number; // what the tenant will actually be charged (invoice + service fee); set when billable
  serviceFeeInCents?: number; // platform service fee added on top of the invoice amount; set when billable
  technicianId?: string;
  isBillable: boolean;
  approvedBy: string;
  invoiceId: string;
  requestId: string;
  vendorId?: string;
  tenantId?: string;
  currency: string;
  amount: number;
  title: string;
  mruid: string;
  cuid: string;
}
export interface UserSignupInitiatedPayload {
  billingInterval: 'monthly' | 'annual'; // Billing frequency
  subscriptionId: string; // MongoDB ObjectId of created subscription
  planLookUpKey: string; // Optional Stripe plan lookup key
  planName: string; // 'personal' | 'starter' | 'professional'
  clientId: string; // MongoDB ObjectId of client/organization
  planId: string; // Stripe price ID (required for paid plans)
  userId: string; // MongoDB ObjectId of user
  email: string; // User email (required for Stripe customer creation)
  cuid: string; // Client unique identifier
}

export interface UnitChangedPayload {
  changeType: 'created' | 'updated' | 'archived' | 'unarchived' | 'status_changed';
  previousStatus?: string; // For status changes
  propertyPid: string; // Frontend-friendly property ID
  propertyId: string; // MongoDB ObjectId as string
  newStatus?: string; // For status changes
  unitId?: string; // Unit ID (for updates/status changes)
  userId: string; // User who made the change
  cuid: string; // Client ID
}

export interface JobNotificationPayload {
  metadata?: {
    totalItems?: number;
    processedItems?: number;
    successCount?: number;
    failedCount?: number;
    errors?: Array<{ item: string; error: string }>;
    message?: string;
    [key: string]: any; // Allow job-specific fields
  };
  jobType: JobType;
  progress: number; // 0-100
  stage: JobStage;
  userId: string;
  jobId: string;
  cuid: string;
}

export interface IEventBus {
  publishEvent<T extends keyof EventPayloadMap>(
    eventType: T,
    payload: EventPayloadMap[T],
    options?: {
      delay?: number;
      priority?: number;
      userId?: string;
      source?: string;
    }
  ): Promise<Job<any>>;

  subscribeToEvent<T extends keyof EventPayloadMap>(
    eventType: T,
    handler: (data: EventPayloadMap[T]) => Promise<void>
  ): void;
}

export interface PaymentRefundedPayload {
  totalRefunded?: number; // cumulative refunded cents on the payment
  refundAmount: number;
  isPartial?: boolean;
  currency?: string;
  tenantId?: string; // User _id or Profile _id
  chargeId: string;
  amount?: number; // this refund, cents
  reason?: string;
  pytuid: string;
  cuid: string;
}

export interface UnitBatchChangedPayload {
  unitsCreated: number; // Number of units created
  propertyPid: string; // Frontend-friendly property ID
  unitsFailed: number; // Number of units that failed to create
  propertyId: string; // MongoDB ObjectId as string
  userId: string; // User who made the change
  cuid: string; // Client ID
}

export interface PaymentRequestCreatedPayload {
  acceptedPaymentMethod?: string; // lease payment method — 'auto-debit' means the bank account is charged
  amountInCents: number;
  paymentType?: string;
  tenantUserId: string; // User._id — used for SSE routing
  currency?: string;
  pytuid: string;
  dueDate: Date;
  cuid: string;
}

export interface PaymentSucceededPayload {
  // Set when the emitter already added a facility top-up to its wallet
  walletCredited?: boolean;
  paymentType?: string;
  receiptUrl?: string;
  currency?: string;
  invoiceId: string;
  tenantId?: string;
  pytuid: string;
  amount: number;
  cuid: string;
  paidAt: Date;
}

export interface PadPreDebitNotificationPayload {
  mandateReference?: string;
  accountLast4?: string;
  paymentType?: string;
  debitDate?: Date; // planned debit date — always set by the cron advance-notice job
  currency: string;
  tenantId: string;
  amount: number;
  pytuid: string;
  cuid: string;
}

export interface UploadFailedPayload {
  error: {
    message: string;
    code?: string;
    stack?: string;
  };
  resourceType: string;
  /** Which resource the upload belonged to (e.g. 'lease', 'property') — listeners filter on it. */
  resourceName: string;
  resourceId: string;
}

export interface LeaseRenewedPayload {
  originalLeaseId: string;
  propertyUnitId?: string;
  renewalLeaseId: string;
  approvalStatus: string;
  rentAmount: number;
  propertyId: string;
  tenantId: string;
  startDate: Date;
  status: string;
  endDate: Date;
  cuid: string;
}

export interface InvitationEventPayload {
  invitationId: string; // MongoDB ObjectId of invitation
  inviteeEmail: string; // Email of person invited
  clientId: string; // MongoDB ObjectId of client
  role: string; // Role being invited to
  cuid: string; // Client unique ID
}

export interface PdfGenerationRequestedPayload {
  reportOptions?: { includePhotos: boolean; forceRegenerate: boolean };
  senderInfo?: {
    email: string;
    name: string;
  };
  jobId: string | number;
  resource: ResourceInfo;
  templateType?: string;
  cuid: string;
}

export interface EmailFailedPayload {
  error: {
    message: string;
    code?: string;
  };
  jobData: Record<string, any>;
  emailType: MailType;
  subject: string;
  /** True on the last attempt: the email will not be retried. */
  final: boolean;
  to: string;
}

/**
 * Emitted when an approved billable invoice could not be turned into a tenant charge
 * (no tenant on the request, or the tenant's profile is missing). The PM must bill manually.
 */
export interface MaintenanceChargeSkippedPayload {
  reason: 'no_tenant' | 'tenant_profile_not_found';
  notifyUserId?: string; // the PM who approved the invoice
  amountInCents: number;
  currency?: string;
  title?: string;
  mruid: string;
  cuid: string;
}

export interface PayoutFailedPayload {
  ownerType?: 'client' | 'vendor';
  method?: 'standard' | 'instant';
  amountInCents: number;
  failureCode?: string;
  accountId: string;
  payoutId: string;
  currency: string;
  reason?: string;
  cuid: string;
}

/** Money arrived that couldn't be recorded against its charge (wrong amount, unknown charge). */
export interface PaymentNeedsReviewPayload {
  reference: string; // the provider's transaction reference, to find it in their dashboard
  currency: string;
  pytuid?: string; // missing when no charge matched
  amount: number; // cents
  cuid: string;
}

export interface UploadCompletedPayload {
  senderInfo?: {
    email: string;
    name: string;
  };
  results: UploadResult[];
  resourceName: string;
  resourceType: string;
  resourceId: string;
  fieldName: string;
  actorId: string;
}

export interface MaintenanceChargeCreatedPayload {
  serviceFeeInCents?: number;
  amountInCents: number;
  tenantId: string;
  currency: string;
  pytuid: string;
  title: string;
  mruid: string;
  dueDate: Date;
  cuid: string;
}

export interface PayoutPaidPayload {
  ownerType?: 'client' | 'vendor';
  method?: 'standard' | 'instant';
  amountInCents: number;
  accountId: string;
  arrivalDate: Date;
  payoutId: string;
  currency: string;
  cuid: string;
}

export interface PdfGeneratedPayload {
  senderInfo?: {
    email: string;
    name: string;
  };
  generationTime?: number;
  jobId: string | number;
  fileSize?: number;
  leaseId: string;
  pdfUrl: string;
  s3Key: string;
}

export interface MaintenanceRequestCreatedPayload {
  propertyId: string;
  requestId: string;
  tenantId?: string;
  category: string;
  priority: string;
  unitId?: string;
  mruid: string;
  title: string;
  cuid: string;
}

export interface MaintenanceWorkOrderRejectedPayload {
  rejectionReason: string;
  technicianId?: string;
  rejectedBy: string;
  tenantId?: string;
  requestId: string;
  vendorId?: string;
  mruid: string;
  cuid: string;
}

export interface MaintenanceInvoiceRejectedPayload {
  rejectionReason: string;
  technicianId?: string;
  rejectedBy: string;
  invoiceId: string;
  requestId: string;
  vendorId?: string;
  mruid: string;
  cuid: string;
}

export interface LeaseRenewalRequestedPayload {
  renewalTermMonths?: number;
  propertyUnitId?: string;
  requestedBy: string;
  propertyId: string;
  tenantId: string;
  leaseId: string;
  luid: string;
  cuid: string;
}

export interface MaintenanceRequestCompletedPayload {
  technicianId?: string;
  completedBy: string;
  actualCost?: number;
  requestId: string;
  vendorId?: string;
  tenantId: string;
  mruid: string;
  cuid: string;
}

export interface LeaseRenewalRequestDecisionPayload {
  rejectionReason?: string;
  renewalLuid?: string;
  decidedBy: string;
  approved: boolean;
  tenantId: string;
  leaseId: string;
  luid: string;
  cuid: string;
}

export interface VacateRequestDecisionPayload {
  adjustedMoveOutDate?: Date;
  rejectionReason?: string;
  decidedBy: string;
  approved: boolean;
  tenantId: string;
  leaseId: string;
  luid: string;
  cuid: string;
}

export interface PaymentRetriedWithCardPayload {
  failureReason?: string;
  cardLast4?: string;
  tenantId: string; // User _id or Profile _id
  currency: string;
  amount: number;
  pytuid: string;
  cuid: string;
}

/** Heads-up to a tenant who pays rent themselves (not auto-debit) that rent is due soon. */
export interface RentPaymentReminderPayload {
  leaseId?: string;
  currency: string;
  tenantId: string;
  amount: number; // cents, including any tenant-paid fee
  pytuid: string;
  dueDate: Date;
  cuid: string;
}

export interface MaintenanceFeedbackSubmittedPayload {
  feedbackStatus: 'confirmed' | 'disputed';
  requestId: string;
  vendorId?: string;
  tenantId: string;
  rating?: number;
  mruid: string;
  cuid: string;
}
export interface InspectionApprovedPayload {
  depositAmount?: number;
  refundAmount?: number;
  inspectorUid?: string;
  currency?: string;
  tenantId: string;
  leaseId: string;
  iuid: string;
  cuid: string;
}

export interface PaymentFailedPayload {
  hostedInvoiceUrl?: string;
  failureReason?: string;
  currency?: string;
  invoiceId: string;
  tenantId?: string;
  amount?: number;
  pytuid: string;
  cuid: string;
}

export interface MaintenanceInvoiceSubmittedPayload {
  invoiceId?: string;
  requestId: string;
  vendorId: string;
  currency: string;
  invuid?: string;
  amount: number;
  mruid: string;
  cuid: string;
}

export interface PaymentDisputeCreatedPayload {
  invoiceNumber: string;
  disputeId: string;
  chargeId: string;
  currency: string;
  pytuid: string;
  amount: number;
  reason: string;
  cuid: string;
}

export interface MaintenanceRequestWorkDonePayload {
  invoiceDeadline: string;
  completedBy: string;
  requestId: string;
  vendorId?: string;
  tenantId?: string;
  mruid: string;
  cuid: string;
}

export interface MaintenanceRequestUpdatedPayload {
  previousStatus: string;
  propertyId?: string;
  managedBy?: string;
  requestId: string;
  newStatus: string;
  mruid: string;
  cuid: string;
}

export interface MaintenanceWorkOrderApprovedPayload {
  technicianId?: string;
  approvedBy: string;
  tenantId?: string;
  requestId: string;
  vendorId?: string;
  mruid: string;
  cuid: string;
}

// Generic background job notification payload
export type JobType =
  | 'csv_invitation'
  | 'csv_bulk_user'
  | 'file_upload'
  | 'video_processing'
  | 'image_processing'
  | 'document_processing'
  | 'report_generation'
  | 'bulk_operation';

export interface PaymentCancelledPayload {
  amountInCents: number;
  tenantUserId: string; // User._id — for SSE routing
  currency?: string;
  reason?: string;
  pytuid: string;
  cuid: string;
}

export interface MaintenanceRequestAssignedPayload {
  scheduledDate?: Date;
  assignedBy: string;
  requestId: string;
  tenantId?: string;
  vendorId: string;
  mruid: string;
  cuid: string;
}

export interface MaintenanceRequestCancelledPayload {
  technicianId?: string;
  requestId: string;
  vendorId?: string;
  tenantId: string;
  reason?: string;
  mruid: string;
  cuid: string;
}

export interface InvoiceGeneratedPayload {
  generationTime?: number;
  jobId: string | number;
  invoiceUrl: string;
  fileSize?: number;
  pytuid: string;
  s3Key: string;
  cuid: string;
}

export interface SubscriptionRenewalUpcomingPayload {
  stripeSubscriptionId: string;
  amountInCents: number;
  renewalDate: Date;
  planName: string;
  currency: string;
  cuid: string;
}

export interface MaintenanceVendorPaidPayload {
  amountInCents: number;
  transferId: string;
  currency?: string;
  vendorId: string;
  invuid: string;
  mruid: string;
  cuid: string;
}

export interface MaintenanceWorkOrderSubmittedPayload {
  estimatedCostInCents: number;
  scheduledDate?: Date;
  requestId: string;
  vendorId: string;
  mruid: string;
  cuid: string;
}

export interface InspectionReminderPayload {
  type: InspectionType;
  scheduledDate: Date;
  propertyId: string;
  tenantId: string;
  iuid?: string;
  luid?: string;
  cuid: string;
}

export interface PaymentDisputeLostPayload {
  invoiceNumber: string;
  disputeId: string;
  chargeId: string;
  currency: string;
  pytuid: string;
  amount: number;
  cuid: string;
}

export interface PaymentDisputeWonPayload {
  invoiceNumber: string;
  disputeId: string;
  chargeId: string;
  currency: string;
  pytuid: string;
  amount: number;
  cuid: string;
}

/** A refund the payment provider accepted later failed, so the tenant's money did not go back. */
/** A manager rejected a tenant's proof of payment; the charge is still owed. */
export interface PaymentProofRejectedPayload {
  currency: string;
  tenantId: string; // Profile _id
  amount: number; // cents
  pytuid: string;
  reason: string;
  cuid: string;
}

export interface PadMandateConfirmedPayload {
  institutionName?: string;
  accountLast4?: string;
  pmAccountId: string;
  mandateId: string;
  tenantId: string;
  cuid: string;
}

export interface PaymentOverduePayload {
  paymentType: string;
  currency?: string;
  tenantId?: string;
  pytuid: string;
  amount: number;
  dueDate: Date;
  cuid: string;
}

export interface PaymentDisputeReversalFailedPayload {
  transferId: string;
  disputeId: string;
  currency: string;
  pytuid: string;
  amount: number;
  cuid: string;
}

export interface InspectionScheduledPayload {
  type: InspectionType;
  scheduledDate: Date;
  propertyId: string;
  tenantId?: string;
  iuid: string;
  cuid: string;
}

export interface MaintenanceRequestDeclinedPayload {
  requestId: string;
  tenantId?: string;
  vendorId: string;
  reason?: string;
  mruid: string;
  cuid: string;
}

export interface PaymentProcessorVerifiedPayload {
  ownerType: 'client' | 'vendor' | null;
  accountId: string;
  verifiedAt: Date;
  vuid?: string;
  cuid: string;
}

export interface MaintenanceChargePaidPayload {
  amountInCents: number;
  currency?: string;
  chargeId?: string;
  pytuid: string;
  mruid: string;
  cuid: string;
}

/** The landlord's payout bank changed: managers are alerted, since this redirects where rent goes. */
/** A vendor's payout bank changed: the vendor's account holder is alerted, since it decides
 * where their money goes. */
export interface VendorPayoutBankAccountChangedPayload {
  accountNumberLast4: string;
  recipientUserId: string;
  bankName: string;
  vuid: string;
  cuid: string;
}

export interface LeaseExpiredPayload {
  reason: 'terminated' | 'expired';
  tenantId: string;
  leaseId: string;
  expiredAt: Date;
  luid: string;
  cuid: string;
}

export interface VacateRequestEventPayload {
  requestedMoveOutDate: Date;
  tenantId: string;
  leaseId: string;
  reason: string;
  luid: string;
  cuid: string;
}

export interface PadDebitInitiatedPayload {
  tenantId: string; // User _id or Profile _id
  currency: string;
  amount: number;
  pytuid: string;
  cuid: string;
}

export interface InspectionRejectedPayload {
  inspectorUid: string;
  tenantId: string;
  isFinal: boolean;
  reason: string;
  iuid: string;
  cuid: string;
}

export interface InvoiceOverduePayload {
  invoiceId: string;
  tenantId?: string;
  currency: string;
  pytuid: string;
  amount: number;
  cuid: string;
}

export interface DepositRefundFailedPayload {
  currency: string;
  leaseId: string;
  amount: number;
  reason: string;
  pytuid: string;
  cuid: string;
}

/** A vendor bank transfer failed or was returned by the bank; the payout can be retried. */
export interface MaintenanceVendorPayoutFailedPayload {
  amountInCents: number;
  reason?: string;
  invuid: string;
  mruid: string;
  cuid: string;
}

export interface MaintenanceRequestAcceptedPayload {
  requestId: string;
  tenantId?: string;
  vendorId: string;
  mruid: string;
  cuid: string;
}

export interface InspectionSubmittedPayload {
  type: InspectionType;
  inspectorUid: string;
  tenantId: string;
  iuid: string;
  cuid: string;
}

export interface InspectionReviewedPayload {
  type: InspectionType;
  inspectorUid: string;
  tenantId: string;
  iuid: string;
  cuid: string;
}

export interface InspectionDisputedPayload {
  disputeNotes: string;
  inspectorUid: string;
  tenantId: string;
  iuid: string;
  cuid: string;
}

export interface PayoutBankAccountChangedPayload {
  accountNumberLast4: string;
  changedByUserId: string;
  bankName: string;
  cuid: string;
}

export interface GuestPassCreatedPayload {
  visitorName: string;
  propertyId: string;
  createdBy: string;
  vpuid: string;
  cuid: string;
}

export interface PaymentMethodSetupCompletedPayload {
  paymentMethodId: string;
  pmAccountId: string;
  tenantId: string;
  cuid: string;
}

export type GuestPassExpiredPayload = {
  passes: Pick<GuestPassCreatedPayload, 'vpuid' | 'cuid'>[];
  expiredAt: Date;
  count: number;
};

export interface PropertyCreatedPayload {
  maxAllowedUnits: number;
  unitsCreated: number;
  propertyId: string;
  clientId: string;
}

export interface MaintenanceAutoVendorPaidPayload {
  amountInCents: number;
  vendorName: string;
  mruid: string;
  cuid: string;
}

export interface UserArchivePayload {
  archivedBy: string;
  createdAt: Date;
  roles: string[];
  userId: string;
  cuid: string;
}

export type GuestPassRevokedPayload = Pick<GuestPassCreatedPayload, 'vpuid' | 'cuid'> & {
  revokedBy: string;
  revokedAt: Date;
};

export interface MaintenanceFundsAvailablePayload {
  amountInCents: number;
  invuid: string;
  mruid: string;
  cuid: string;
}

export interface PaymentRefundFailedPayload {
  currency: string;
  amount: number; // cents
  pytuid: string;
  cuid: string;
}

export interface PlanDowngradedPayload {
  disabledFeatures: string[];
  fromPlan: string;
  toPlan: string;
  cuid: string;
}

export interface InspectionAIAnalyzedPayload {
  riskFlagCount: number;
  costUSD: number;
  iuid: string;
  cuid: string;
}

export interface InspectionCancelledPayload {
  type: InspectionType;
  tenantId?: string;
  iuid: string;
  cuid: string;
}

export type GuestPassAcknowledgedPayload = Pick<GuestPassCreatedPayload, 'vpuid' | 'cuid'> & {
  acknowledgedBy: string;
};

export interface UserDisconnectedPayload {
  disconnectedBy: string;
  userId: string;
  cuid: string;
  uid: string;
}
export type GuestPassValidatedPayload = Pick<GuestPassCreatedPayload, 'vpuid' | 'cuid'> & {
  validatedBy: string;
};

export interface EventMetadata {
  requestId?: string;
  timestamp: number;
  source?: string;
  userId?: string;
}

export interface ExpenseEventPayload {
  category?: string;
  amount?: number;
  expuid: string;
  cuid: string;
}

export interface EventPayload<T = unknown> {
  metadata: EventMetadata;
  eventType: EventTypes;
  payload: T;
}

export interface PdfGenerationFailedPayload {
  jobId: string | number;
  resourceId: string;
  error: string;
}

export interface MaintenanceAITriageCompletedPayload {
  tenantId: string;
  mruid: string;
  cuid: string;
}

export interface AccountClosureInitiatedPayload {
  initiatedBy: string;
  reason?: string;
  cuid: string;
}

// Generic email event payloads
export interface EmailSentPayload {
  jobData: Record<string, any>;
  emailType: MailType;
  sentAt: Date;
}

export type DeleteRemoteAssetPayload = AssetIdentifiersPayload;

export type DeleteLocalAssetPayload = AssetIdentifiersPayload;

export type JobStage = 'started' | 'completed' | 'failed';

type AssetIdentifiersPayload = string[];
