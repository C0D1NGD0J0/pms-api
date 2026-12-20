import dayjs from 'dayjs';
import { Schema, model } from 'mongoose';
import { LEASE_CONSTANTS } from '@utils/constants';
import { FinancialCalculator } from '@utils/financial';
import { generateShortUID, createLogger } from '@utils/index';
import {
  ILeaseESignatureStatusEnum,
  ILeaseDocument,
  LeaseStatus,
  LeaseType,
} from '@interfaces/lease.interface';

const logger = createLogger('LeaseModel');

const LeaseSchema = new Schema<ILeaseDocument>(
  {
    luid: {
      type: String,
      required: true,
      unique: true,
      index: true,
      immutable: true,
      default: () => generateShortUID(),
    },
    cuid: {
      type: String,
      required: [true, 'Client ID is required'],
      index: true,
      immutable: true,
    },
    leaseNumber: {
      type: String,
      unique: true,
      trim: true,
      index: true,
    },
    status: {
      type: String,
      enum: Object.values(LeaseStatus),
      default: LeaseStatus.DRAFT,
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: Object.values(LeaseType),
      default: LeaseType.FIXED_TERM,
      required: [true, 'Lease type is required'],
      index: true,
    },
    previousLeaseId: {
      type: Schema.Types.ObjectId,
      ref: 'Lease',
      index: true,
      required: false,
    },
    autoSendInfo: {
      sent: {
        type: Boolean,
        default: false,
      },
      sentAt: {
        type: Date,
      },
      failureReason: {
        type: String,
        enum: ['not_approved', 'auto_send_disabled', 'no_provider', 'original_lease_expired'],
      },
      failedAt: {
        type: Date,
      },
    },
    templateType: {
      type: String,
      enum: [
        'generic',
        'residential-single-family',
        'residential-apartment',
        'commercial-office',
        'commercial-retail',
        'short-term-rental',
      ] as const,
      default: 'generic',
      required: [true, 'Template type is required'],
      index: true,
    },
    tenantId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Tenant ID is required'],
      index: true,
    },
    useInvitationIdAsTenantId: {
      type: Boolean,
      default: false,
      index: true,
    },
    property: {
      id: {
        type: Schema.Types.ObjectId,
        ref: 'Property',
        required: [true, 'Property ID is required'],
        index: true,
      },
      unitId: {
        type: Schema.Types.ObjectId,
        ref: 'PropertyUnit',
        index: true,
      },
      address: {
        type: String,
        required: [true, 'Property address is required'],
        trim: true,
      },
      managedBy: {
        type: Schema.Types.ObjectId,
        ref: 'User',
        index: true,
      },
    },
    duration: {
      startDate: {
        type: Date,
        required: [true, 'Lease start date is required'],
        index: true,
      },
      endDate: {
        type: Date,
        required: [true, 'Lease end date is required'],
        index: true,
        validate: {
          validator: function (this: ILeaseDocument, value: Date) {
            return !this.duration?.startDate || value > this.duration.startDate;
          },
          message: 'End date must be after start date',
        },
      },
      moveInDate: {
        type: Date,
        validate: {
          validator: function (this: ILeaseDocument, value: Date) {
            return !this.duration?.startDate || value >= this.duration.startDate;
          },
          message: 'Move-in date cannot be before start date',
        },
      },
      moveOutDate: {
        type: Date,
        validate: {
          validator: function (this: ILeaseDocument, value: Date) {
            return !this.duration?.endDate || value <= this.duration.endDate;
          },
          message: 'Move-out date cannot be after end date',
        },
      },
      terminationDate: {
        type: Date,
      },
    },
    fees: {
      rentAmount: {
        type: Number,
        required: [true, 'Monthly rent is required'],
        min: [0, 'Monthly rent cannot be negative'],
      },
      securityDeposit: {
        type: Number,
        required: [true, 'Security deposit is required'],
        min: [0, 'Security deposit cannot be negative'],
        default: 0,
      },
      rentDueDay: {
        type: Number,
        required: [true, 'Rent due day is required'],
        min: [1, 'Rent due day must be between 1-31'],
        max: [31, 'Rent due day must be between 1-31'],
        default: 1,
      },
      currency: {
        type: String,
        required: [true, 'Currency is required'],
        default: 'USD',
        uppercase: true,
        trim: true,
      },
      lateFeeAmount: {
        type: Number,
        min: 0,
        default: 0,
      },
      lateFeeDays: {
        type: Number,
        min: 1,
        default: 5,
      },
      lateFeeType: {
        type: String,
        enum: ['fixed', 'percentage'],
        default: 'fixed',
      },
      lateFeePercentage: {
        type: Number,
        min: 0,
        max: 100,
      },
      acceptedPaymentMethod: {
        type: String,
        required: true,
        enum: ['auto-debit', 'cash', 'e-transfer', 'check', 'bank-transfer'],
      },
      // Only applies to auto-debit leases; 'tenant' adds the bank fee to the charge
      processingFeePayer: {
        type: String,
        enum: ['landlord', 'tenant'],
        default: 'landlord',
      },
      paymentInstructions: {
        type: String,
        trim: true,
        maxlength: [1000, 'Payment instructions cannot exceed 1000 characters'],
      },
      paymentFrequency: {
        type: String,
        enum: ['monthly', 'annual'],
        default: 'monthly',
      },
      annualRentAmount: {
        type: Number,
        min: [1, 'Annual rent must be greater than 0'],
        required: [
          function (this: ILeaseDocument) {
            return this.fees?.paymentFrequency === 'annual';
          },
          'Annual rent is required for leases paid yearly',
        ],
      },
      facility: {
        enabled: { type: Boolean, default: false },
        // Set once the wallet is settled at move-out; guards against settling twice
        settledAt: { type: Date, default: null },
        overrides: [
          {
            itemKey: { type: String, required: true },
            amountInCents: { type: Number, min: 0, required: true },
            _id: false,
          },
        ],
      },
    },
    coTenants: [
      {
        name: {
          type: String,
          required: true,
          trim: true,
        },
        email: {
          type: String,
          required: true,
          trim: true,
          lowercase: true,
          match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address'],
        },
        phone: {
          type: String,
          required: true,
          trim: true,
        },
        occupation: {
          type: String,
          trim: true,
        },
        _id: false,
      },
    ],
    utilitiesIncluded: [
      {
        type: String,
        enum: [
          'water',
          'gas',
          'electricity',
          'internet',
          'cable',
          'trash',
          'sewer',
          'heating',
          'cooling',
        ],
      },
    ],
    includeManagementFee: { type: Boolean, default: false },
    includeParkingInfo: { type: Boolean, default: false },
    generateFirstPaymentOnActivation: { type: Boolean, default: false },
    autoScheduleInspection: {
      moveIn: { type: Boolean, default: true },
      moveOut: { type: Boolean, default: false },
    },
    petPolicy: {
      allowed: {
        type: Boolean,
        required: true,
        default: false,
      },
      deposit: {
        type: Number,
        min: 0,
        default: 0,
      },
      monthlyFee: {
        type: Number,
        min: 0,
        default: 0,
      },
      types: [
        {
          type: String,
          trim: true,
        },
      ],
      maxPets: {
        type: Number,
        min: 0,
        default: 0,
      },
    },
    legalTerms: {
      text: {
        type: String,
        trim: true,
      },
      html: {
        type: String,
      },
      url: {
        type: String,
        trim: true,
      },
    },
    renewalOptions: {
      autoRenew: {
        type: Boolean,
        default: false,
      },
      renewalTermMonths: {
        type: Number,
        min: 0,
        max: 24,
      },
      noticePeriodDays: {
        type: Number,
        min: 0,
        default: 30,
      },
      autoApproveRenewal: {
        type: Boolean,
        default: false,
      },
      daysBeforeExpiryToGenerateRenewal: {
        type: Number,
        default: 14,
      },
      daysBeforeExpiryToAutoSendSignature: {
        type: Number,
        default: 7,
      },
      enableAutoSendForSignature: {
        type: Boolean,
        default: true,
      },
    },
    leaseDocuments: [
      {
        documentType: {
          type: String,
          // signed_lease: the executed copy (BoldSign's completed PDF or a manual upload)
          enum: ['lease_agreement', 'signed_lease', 'other'],
          default: 'lease_agreement',
        },
        url: {
          type: String,
          required: true,
        },
        key: {
          type: String,
          required: true,
        },
        filename: {
          type: String,
          required: true,
        },
        mimeType: {
          type: String,
          default: 'application/pdf',
        },
        size: {
          type: Number,
          min: 0,
        },
        uploadedAt: {
          type: Date,
          default: Date.now,
        },
        uploadedBy: {
          type: Schema.Types.ObjectId,
          ref: 'User',
          required: true,
        },
        status: {
          type: String,
          enum: ['active', 'inactive', 'failed', 'deleted'],
          default: 'active',
        },
        error: {
          type: String,
          default: null,
        },
        _id: false,
      },
    ],
    signingMethod: {
      type: String,
      enum: ['manual', 'electronic', 'pending'],
      default: 'pending',
      required: true,
    },
    signedDate: {
      type: Date,
      index: true,
    },
    activatedAt: {
      type: Date,
    },
    activatedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    eSignature: {
      provider: {
        type: String,
        enum: ['hellosign', 'docusign', 'boldsign'],
        default: 'boldsign',
        select: false,
      },
      envelopeId: {
        type: String,
        trim: true,
      },
      status: {
        type: String,
        enum: Object.values(ILeaseESignatureStatusEnum),
        default: ILeaseESignatureStatusEnum.NOT_SENT,
      },
      sentAt: {
        type: Date,
      },
      completedAt: {
        type: Date,
      },
      signingUrl: {
        type: String,
        trim: true,
      },
      declinedReason: {
        type: String,
        trim: true,
      },
      errorMessage: {
        type: String,
        trim: true,
      },
      failedAt: {
        type: Date,
      },
    },
    signatures: [
      {
        userId: {
          type: Schema.Types.ObjectId,
          ref: 'User',
        },
        signerInfo: {
          name: {
            type: String,
            trim: true,
          },
          email: {
            type: String,
            trim: true,
            match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address'],
          },
        },
        coTenantInfo: {
          name: {
            type: String,
            trim: true,
          },
          email: {
            type: String,
            trim: true,
            match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address'],
          },
        },
        landlordInfo: {
          name: {
            type: String,
            trim: true,
          },
          email: {
            type: String,
            trim: true,
            match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address'],
          },
          phone: {
            type: String,
            trim: true,
          },
        },
        role: {
          type: String,
          enum: ['tenant', 'co_tenant', 'landlord', 'property_manager'],
          required: true,
        },
        signedAt: {
          type: Date,
        },
        signatureMethod: {
          type: String,
          enum: ['manual', 'electronic'],
          required: true,
        },
        ipAddress: {
          type: String,
          trim: true,
        },
        providerSignatureId: {
          type: String,
          trim: true,
        },
        _id: false,
      },
    ],
    vacateRequest: {
      status: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
      },
      requestedMoveOutDate: {
        type: Date,
      },
      reason: {
        type: String,
        trim: true,
        maxlength: 1000,
      },
      submittedAt: {
        type: Date,
      },
      decision: {
        decidedBy: {
          type: Schema.Types.ObjectId,
          ref: 'User',
        },
        decidedAt: {
          type: Date,
        },
        adjustedMoveOutDate: {
          type: Date,
        },
        rejectionReason: {
          type: String,
          trim: true,
          maxlength: 1000,
        },
      },
    },
    renewalRequest: {
      status: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
      },
      requestedTermMonths: { type: Number },
      message: { type: String, trim: true },
      submittedAt: { type: Date },
      holdUntil: { type: Date },
      decision: {
        decidedBy: { type: Schema.Types.Mixed },
        decidedAt: { type: Date },
        rejectionReason: { type: String, trim: true },
      },
    },
    terminationReason: {
      type: String,
      trim: true,
    },
    internalNotes: [
      {
        note: {
          type: String,
          required: true,
          maxlength: 10000,
        },
        html: {
          type: String,
          required: false,
          maxlength: 10000,
        },
        author: {
          type: String,
          required: true,
        },
        authorId: {
          type: Schema.Types.ObjectId,
          ref: 'User',
          required: true,
        },
        timestamp: {
          type: Date,
          default: Date.now,
          required: true,
        },
        _id: false,
      },
    ],
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Creator user ID is required'],
      index: true,
    },

    lastModifiedBy: [
      {
        userId: {
          type: Schema.Types.ObjectId,
          ref: 'User',
          required: true,
        },
        name: {
          type: String,
          required: true,
          trim: true,
        },
        date: {
          type: Date,
          required: true,
          default: Date.now,
        },
        action: {
          type: String,
          enum: [
            'created',
            'updated',
            'activated',
            'terminated',
            'cancelled',
            'renewed',
            'completed',
            'expired',
          ],
          required: true,
        },
        _id: false,
      },
    ],
    approvalStatus: {
      type: String,
      enum: ['approved', 'rejected', 'pending', 'draft'],
      default: 'draft',
      index: true,
    },
    approvalDetails: [
      {
        action: {
          type: String,
          enum: ['created', 'submitted', 'approved', 'rejected', 'updated', 'overridden'],
          required: true,
        },
        actor: {
          type: Schema.Types.ObjectId,
          ref: 'User',
          required: true,
        },
        timestamp: {
          type: Date,
          required: true,
          default: Date.now,
        },
        notes: {
          type: String,
          trim: true,
          maxlength: 500,
        },
        rejectionReason: {
          type: String,
          trim: true,
          maxlength: 500,
        },
        metadata: {
          type: Schema.Types.Mixed,
        },
        _id: false,
      },
    ],
    pendingChanges: {
      type: Schema.Types.Mixed,
      default: null,
    },
    deletedAt: {
      type: Date,
      default: null,
      index: true,
    },
    deletedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true, getters: true },
    toObject: { virtuals: true, getters: true },
  }
);

LeaseSchema.index({ cuid: 1, status: 1 });
LeaseSchema.index({ cuid: 1, tenantId: 1 });
LeaseSchema.index({ cuid: 1, useInvitationIdAsTenantId: 1, tenantId: 1 });
LeaseSchema.index({ cuid: 1, 'property.id': 1 });
LeaseSchema.index({ cuid: 1, 'property.unitId': 1 });
LeaseSchema.index({ cuid: 1, 'duration.endDate': 1, status: 1 });
LeaseSchema.index({ cuid: 1, 'duration.startDate': 1, 'duration.endDate': 1 });
LeaseSchema.index({ cuid: 1, createdAt: -1 });
LeaseSchema.index({ cuid: 1, approvalStatus: 1 });

/**
 * remaining days until lease expiration
 */
LeaseSchema.virtual('daysUntilExpiry').get(function (this: ILeaseDocument) {
  if (!this.duration?.endDate) return null;
  // A terminated lease ended early: its original end date no longer counts down
  if (this.status === LeaseStatus.TERMINATED) return null;
  return dayjs(this.duration.endDate).startOf('day').diff(dayjs().startOf('day'), 'day');
});

/**
 * lease duration in months
 */
LeaseSchema.virtual('durationMonths').get(function (this: ILeaseDocument) {
  if (!this.duration?.startDate || !this.duration?.endDate) return null;
  const start = new Date(this.duration.startDate);
  const end = new Date(this.duration.endDate);
  const months =
    (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
  return months;
});

/**
 * returns true if lease expires within 60 days
 */
LeaseSchema.virtual('isExpiringSoon').get(function (this: ILeaseDocument) {
  const daysUntilExpiry = this.daysUntilExpiry;
  return daysUntilExpiry !== null && daysUntilExpiry > 0 && daysUntilExpiry <= 60;
});

/**
 * True when the lease has ended but is still within the grace period window.
 * Only applies to ACTIVE leases whose endDate has passed.
 */
LeaseSchema.virtual('isInGracePeriod').get(function (this: ILeaseDocument) {
  const daysUntilExpiry = this.daysUntilExpiry;
  if (daysUntilExpiry == null || daysUntilExpiry > 0) return false;
  return Math.abs(daysUntilExpiry) <= LEASE_CONSTANTS.GRACE_PERIOD_DAYS;
});

LeaseSchema.virtual('expiryGracePeriodDays').get(function () {
  return LEASE_CONSTANTS.GRACE_PERIOD_DAYS;
});

LeaseSchema.virtual('expiryGracePeriodDaysRemaining').get(function (this: ILeaseDocument) {
  if (!this.isInGracePeriod) return 0;
  const daysUntilExpiry = this.daysUntilExpiry;
  if (daysUntilExpiry == null) return 0;
  return Math.max(0, LEASE_CONSTANTS.GRACE_PERIOD_DAYS - Math.abs(daysUntilExpiry));
});

LeaseSchema.virtual('isActive').get(function (this: ILeaseDocument) {
  return this.status === LeaseStatus.ACTIVE;
});

/**
 * calculates total monthly fees including rent and pet fees
 */
LeaseSchema.virtual('totalMonthlyFees').get(function (this: ILeaseDocument) {
  return FinancialCalculator.leaseFeeBreakdown(this).monthly.total;
});

/**
 * Virtual populate: Tenant information with only safe fields
 * Automatically populates user and profile data without exposing sensitive fields
 */
LeaseSchema.virtual('tenantInfo', {
  ref: 'Profile',
  localField: 'tenantId',
  foreignField: 'user',
  justOne: true,
  options: {
    // The whole avatar (with its key) so responses can sign the link; the bucket is private
    select:
      'personalInfo.firstName personalInfo.lastName personalInfo.phoneNumber personalInfo.avatar',
    populate: {
      path: 'user',
      select: 'uid email activecuid',
    },
  },
});

/**
 * Virtual populate: Property information with only public fields
 * Excludes internal metadata and sensitive property details
 */
LeaseSchema.virtual('propertyInfo', {
  ref: 'Property',
  localField: 'property.id',
  foreignField: '_id',
  justOne: true,
  options: {
    select:
      'pid name address propertyType specifications owner maxAllowedUnits totalUnits managedBy fees',
  },
});

/**
 * Virtual populate: Unit information with only public fields
 * Only populates if property.unitId exists
 */
LeaseSchema.virtual('propertyUnitInfo', {
  ref: 'PropertyUnit',
  localField: 'property.unitId',
  foreignField: '_id',
  justOne: true,
  options: {
    select: 'puid unitNumber floor specifications amenities status fees managedBy',
  },
});

LeaseSchema.pre('save', async function (this: ILeaseDocument) {
  try {
    // Generate lease number on new document
    if (this.isNew && !this.leaseNumber) {
      const year = new Date().getFullYear();
      const shortId = generateShortUID(5);
      this.leaseNumber = `L${year}-${shortId}`;
    }

    // Validate late fee configuration
    if (this.fees?.lateFeeType === 'percentage' && !this.fees?.lateFeePercentage) {
      throw new Error('Late fee percentage is required when late fee type is percentage');
    }

    // Validate renewal options
    if (this.renewalOptions?.autoRenew && !this.renewalOptions?.renewalTermMonths) {
      throw new Error('Renewal term months is required when auto-renew is enabled');
    }

    // Validate pet policy
    if (this.petPolicy?.allowed && this.petPolicy.maxPets === 0) {
      throw new Error('Maximum number of pets must be specified when pets are allowed');
    }
  } catch (error) {
    logger.error('Pre-save validation error:', error);
    throw error;
  }
});

LeaseSchema.pre('validate', function (this: ILeaseDocument) {
  // Validate eSignature provider is required when signingMethod is 'electronic'
  if (this.signingMethod === 'electronic') {
    if (!this.eSignature?.provider) {
      throw new Error(
        'E-signature provider is required when signing method is electronic. Please specify a provider (boldsign, hellosign, docusign, etc.)'
      );
    }
  }

  // Validate that active/pending_signature leases are approved
  if ([LeaseStatus.PENDING_SIGNATURE, LeaseStatus.ACTIVE].includes(this.status)) {
    if (this.approvalStatus !== 'approved') {
      throw new Error(
        `Cannot set lease status to '${this.status}'. Lease must be approved first. Current approval status: '${this.approvalStatus || 'draft'}'`
      );
    }
  }

  // Validate that active/pending_signature leases have required documents
  if ([LeaseStatus.PENDING_SIGNATURE, LeaseStatus.ACTIVE].includes(this.status)) {
    if (!this.leaseDocuments || this.leaseDocuments.length === 0) {
      throw new Error('Lease document is required for active or pending signature leases');
    }
  }

  if (this.status === LeaseStatus.ACTIVE) {
    if (!this.signedDate) {
      throw new Error('Signed date is required for active leases');
    }

    // Must have signing method set (not 'pending')
    if (!this.signingMethod || this.signingMethod === 'pending') {
      throw new Error('Signing method must be set to manual or electronic before activating lease');
    }

    // If electronic signing, must have completed e-signature
    if (this.signingMethod === 'electronic') {
      if (!this.eSignature?.status || this.eSignature.status !== 'signed') {
        throw new Error(
          'Electronic signature must be completed (status: signed) before activating lease'
        );
      }
    }

    if (!this.signatures || this.signatures.length === 0) {
      throw new Error('At least one signature (tenant) is required to activate lease');
    }

    const tenantSigned = this.signatures.some(
      (sig) =>
        sig.userId?.toString() === this.tenantId.toString() && sig.role === 'tenant' && sig.signedAt
    );
    if (!tenantSigned) {
      throw new Error('Tenant must sign the lease before it can be activated');
    }
  }

  if (this.status === LeaseStatus.TERMINATED) {
    if (!this.duration?.terminationDate) {
      throw new Error('Termination date is required for terminated leases');
    }
    if (!this.terminationReason) {
      throw new Error('Termination reason is required for terminated leases');
    }
  }
});

/**
 * checks for overlapping leases
 */
LeaseSchema.methods.hasOverlap = function (startDate: Date, endDate: Date): boolean {
  if (!this.duration?.startDate || !this.duration?.endDate) return false;
  const leaseStart = new Date(this.duration.startDate);
  const leaseEnd = new Date(this.duration.endDate);
  return leaseStart <= endDate && leaseEnd >= startDate;
};

LeaseSchema.methods.softDelete = async function (userId: any) {
  this.deletedAt = new Date();
  this.deletedBy = userId;
  return await this.save();
};

/**
 * Calculate all lease fees
 * Returns all monetary values in CENTS
 *
 * @param options.daysLate - Number of days past due date (for late fee calculation)
 * @returns Complete fee breakdown with all values in cents
 */
LeaseSchema.methods.calculateFees = function (options?: { daysLate?: number }) {
  return FinancialCalculator.leaseFeeBreakdown(this, options);
};

// Compound index to prevent duplicate renewals for the same lease
// Uses partialFilterExpression to only apply to documents with previousLeaseId and not deleted
LeaseSchema.index(
  { previousLeaseId: 1, cuid: 1 },
  {
    unique: true,
    partialFilterExpression: { previousLeaseId: { $exists: true }, deletedAt: null },
    name: 'unique_renewal_per_lease',
  }
);

const LeaseModel = model<ILeaseDocument>('Lease', LeaseSchema);

export default LeaseModel;
