import { randomBytes } from 'crypto';
import { Schema, model } from 'mongoose';
import { generateShortUID } from '@utils/index';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  IPaymentDocument,
  PaymentMethod,
  PaymentSource,
} from '@interfaces/index';

const PaymentSchema = new Schema<IPaymentDocument>(
  {
    pytuid: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
      default: () => generateShortUID(),
    },
    invoiceNumber: {
      type: String,
      required: true,
      unique: true,
    },
    cuid: {
      type: String,
      required: [true, 'Client ID is required'],
      immutable: true,
    },
    paymentType: {
      type: String,
      enum: Object.values(PaymentRecordType),
      required: [true, 'Payment type is required'],
    },
    paymentMethod: {
      type: String,
      enum: Object.values(PaymentMethod),
      default: PaymentMethod.ONLINE,
      required: [true, 'Payment method is required'],
    },
    lease: {
      type: Schema.Types.ObjectId,
      ref: 'Lease',
    },
    propertyId: {
      type: Schema.Types.ObjectId,
      ref: 'Property',
    },
    unitId: {
      type: Schema.Types.ObjectId,
      ref: 'PropertyUnit',
    },
    tenant: {
      type: Schema.Types.ObjectId,
      ref: 'Profile',
      required: [true, 'Tenant is required'],
    },
    baseAmount: {
      type: Number,
      required: [true, 'Base amount is required'],
      min: [0, 'Base amount cannot be negative'],
    },
    processingFee: {
      type: Number,
      default: 0,
      min: [0, 'Processing fee cannot be negative'],
    },
    applicationFee: {
      type: Number,
      default: 0,
      min: [0, 'Application fee cannot be negative'],
    },
    // Bank processing fee added to the tenant's charge (lease.fees.processingFeePayer = 'tenant')
    tenantFee: {
      type: Number,
      default: 0,
      min: [0, 'Tenant fee cannot be negative'],
    },
    platformRevenue: {
      type: Number,
      default: 0,
      min: [0, 'Platform revenue cannot be negative'],
    },
    gatewayPaymentId: {
      type: String,
    },
    gatewayChargeId: {
      type: String,
    },
    stripePaymentMethodType: {
      type: String,
    },
    splitInvoices: [
      {
        invoiceId: { type: String, required: true },
        amount: { type: Number, required: true },
        category: { type: String, enum: ['rent', 'fees'], required: true },
        status: { type: String, enum: ['pending', 'paid', 'failed'], default: 'pending' },
        applicationFee: { type: Number, min: 0 },
        chargeId: String,
        paidAt: Date,
        _id: false,
      },
    ],
    refund: {
      refundedAt: { type: Date },
      refundedBy: { type: String, trim: true },
      amount: {
        type: Number,
        min: [0, 'Refund amount cannot be negative'],
      },
      // Staged deposit refund awaiting manager release; added to `amount` once released
      pendingAmount: {
        type: Number,
        min: [0, 'Pending refund amount cannot be negative'],
      },
      reason: { type: String, trim: true },
      gatewayRefundId: { type: String, trim: true },
      vendorTransferReversalId: { type: String, trim: true },
      failureReason: { type: String, trim: true },
      failedAt: { type: Date },
      // Paystack confirmed the money went back (refund.processed); Stripe refunds settle on creation
      processedAt: { type: Date },
    },
    managerReviewRequired: {
      type: Boolean,
      default: false,
    },
    managerReview: {
      reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      reviewedAt: { type: Date },
      notes: { type: String, trim: true, maxlength: 500 },
    },
    dispute: {
      status: {
        type: String,
        enum: ['open', 'needs_response', 'under_review', 'won', 'lost', 'closed'],
      },
      resolvedAt: { type: Date },
      disputeId: { type: String },
      amount: {
        type: Number,
        min: [0, 'Dispute amount cannot be negative'],
      },
      reason: { type: String, trim: true },
      disputedAt: { type: Date },
    },
    failure: {
      retryCount: { type: Number, default: 0, min: 0 },
      reason: { type: String, trim: true },
      lastFailedAt: { type: Date },
      pmNotifiedAt: { type: Date },
    },
    status: {
      type: String,
      enum: Object.values(PaymentRecordStatus),
      default: PaymentRecordStatus.PENDING,
      required: true,
    },
    dueDate: {
      type: Date,
      required: [true, 'Due date is required'],
    },
    chargedAt: Date,
    cardCheckoutSessionId: String, // latest card checkout session — expired before a new one is opened
    padNoticeSentAt: Date,
    reminderSentAt: Date,
    paidAt: Date,
    period: {
      month: {
        type: Number,
        min: 1,
        max: 12,
      },
      year: {
        type: Number,
        min: 2020,
      },
      // Annual leases bill one period per lease-year (keyed by its anniversary month); missing = monthly
      frequency: {
        type: String,
        enum: ['monthly', 'annual'],
      },
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      default: 'USD',
    },
    description: String,
    receipt: {
      url: {
        type: String,
        validate: {
          validator: function (v: string) {
            return !v || /^https?:\/\/.+/.test(v);
          },
          message: (props: any) => `${props.value} is not a valid URL!`,
        },
      },
      filename: { type: String },
      key: { type: String },
      uploadedAt: { type: Date },
      uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    },
    // Form details of a tenant's proof of an offline payment (the receipt is in `receipt`, the
    // review in `managerReview`)
    tenantProof: {
      type: new Schema(
        {
          paidAt: { type: Date, required: true },
          bankName: { type: String, required: true, trim: true, maxlength: 100 },
          senderName: { type: String, required: true, trim: true, maxlength: 100 },
          reference: { type: String, required: true, trim: true, maxlength: 100 },
          submittedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
    invoiceDocument: {
      url: { type: String },
      key: { type: String },
      generatedAt: { type: Date },
    },
    vendorId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    maintenanceRequestUid: {
      type: String,
      index: true,
      sparse: true,
    },
    recordedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    isManualEntry: {
      type: Boolean,
      default: false,
      required: true,
    },
    paymentSource: {
      type: String,
      enum: ['cron', 'pm_initiated', 'staff_initiated'] satisfies PaymentSource[],
      index: true,
    },
    lineItems: [
      {
        description: { type: String, required: true, trim: true },
        amountInCents: { type: Number, required: true, min: 0 },
        _id: false,
      },
    ],
    notes: [
      {
        note: {
          type: String,
          required: true,
          trim: true,
        },
        author: {
          type: String,
          required: true,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    overdueAt: {
      type: Date,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

PaymentSchema.virtual('maintenanceRequest', {
  ref: 'MaintenanceRequest',
  localField: 'maintenanceRequestUid',
  foreignField: 'mruid',
  justOne: true,
});

PaymentSchema.index({ cuid: 1, status: 1, dueDate: -1 });
PaymentSchema.index({ tenant: 1, dueDate: -1 });
PaymentSchema.index({ cuid: 1, maintenanceRequestUid: 1 });
// One rent record per lease per period. Only lease-bound records are covered: property-mode
// manual rent has no lease, and a null lease would otherwise collide across every client.
// syncAllIndexes() (run once after the DB connects) drops and recreates this index on existing
// databases whenever its options change (Mongoose compares partialFilterExpression).
export const RENT_PERIOD_UNIQUE_INDEX_FILTER = {
  paymentType: PaymentRecordType.RENT,
  deletedAt: null,
  lease: { $type: 'objectId' },
};
PaymentSchema.index(
  { lease: 1, paymentType: 1, 'period.month': 1, 'period.year': 1 },
  { unique: true, partialFilterExpression: RENT_PERIOD_UNIQUE_INDEX_FILTER }
);

PaymentSchema.index({ gatewayPaymentId: 1 }, { unique: true, sparse: true });
PaymentSchema.index({ gatewayChargeId: 1 }, { sparse: true });

PaymentSchema.virtual('isOverdue').get(function (this: IPaymentDocument) {
  return (
    this.status !== PaymentRecordStatus.PAID &&
    this.status !== PaymentRecordStatus.CANCELLED &&
    new Date() > this.dueDate
  );
});

PaymentSchema.virtual('daysOverdue').get(function (this: IPaymentDocument) {
  const isOverdue =
    this.status !== PaymentRecordStatus.PAID &&
    this.status !== PaymentRecordStatus.CANCELLED &&
    new Date() > this.dueDate;

  if (!isOverdue) return 0;
  return Math.floor((Date.now() - this.dueDate.getTime()) / (1000 * 60 * 60 * 24));
});

// pre('validate') runs before Mongoose's required/unique checks,
// ensuring invoiceNumber is always set before validation fires.
PaymentSchema.pre('validate', function () {
  if (!this.invoiceNumber) {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const random = randomBytes(3).toString('hex').toUpperCase();
    this.invoiceNumber = `INV-${year}${month}-${random}`;
  }
});

const PaymentModel = model<IPaymentDocument>('Payment', PaymentSchema);
export default PaymentModel;
