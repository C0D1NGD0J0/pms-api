import { Schema, model } from 'mongoose';
import { generateShortUID } from '@utils/index';
import { ISubscriptionDocument, ISubscriptionStatus } from '@interfaces/index';

const SubscriptionSchema = new Schema<ISubscriptionDocument>(
  {
    suid: {
      type: String,
      required: true,
      unique: true,
      index: true,
      immutable: true,
      default: () => generateShortUID(),
    },
    cuid: { type: String, required: true },
    client: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    planName: {
      type: String,
      enum: ['essential', 'growth', 'portfolio', 'enterprise'] as const,
      required: true,
      default: 'essential',
      index: true,
    },
    status: {
      type: String,
      enum: Object.values(ISubscriptionStatus),
      required: true,
      default: ISubscriptionStatus.ACTIVE,
      index: true,
    },
    startDate: { type: Date, required: true },
    endDate: {
      type: Date,
      required: false,
      validate: {
        validator: function (this: unknown, value: Date | undefined) {
          // In Mongoose 9, `this` can be a Query (update context) or a Document
          if (!this || typeof this !== 'object' || !('planName' in this)) return true;

          const doc = this as ISubscriptionDocument;
          if (doc.planName === 'essential') return true;

          // paid plans with active status must have endDate
          if (doc.status === 'active') {
            return value !== undefined && value !== null;
          }

          // pending_payment: endDate can be undefined set later by Stripe webhook
          return true;
        },
        message: 'End date is required for active paid subscriptions',
      },
    },
    billingInterval: {
      type: String,
      enum: ['monthly', 'annual'],
      required: true,
      default: 'monthly',
      index: true,
    },
    entitlements: {
      eSignature: { type: Boolean, required: true, default: false },
      maintenanceRequestService: { type: Boolean, required: true, default: false },
      guestPassService: { type: Boolean, required: true, default: false },
      reportingAnalytics: { type: Boolean, required: true, default: false },
      leaseTemplates: { type: Boolean, required: true, default: false },
      vendorManagement: { type: Boolean, required: true, default: false },
      smsService: { type: Boolean, required: true, default: false },
      prioritySupport: { type: Boolean, default: false },
      aiTriage: { type: Boolean, required: true, default: false },
      aiInvoiceScanning: { type: Boolean, required: true, default: false },
      inspectionService: { type: Boolean, default: false },
      aiInspectionAnalysis: { type: Boolean, default: false },
      aiReportAnalysis: { type: Boolean, default: false },
      expenseTracking: { type: Boolean, default: false },
      whiteLabelling: { type: Boolean, default: false },
      facilityWallet: { type: Boolean, default: false },
    },
    billing: {
      customerId: {
        type: String,
        validate: {
          validator: function (this: any, value: string | undefined) {
            const parent = this && typeof this.parent === 'function' ? this.parent() : null;
            if (!parent || parent.planName === 'essential') {
              return true;
            }
            return value !== undefined && value !== null && value !== '';
          },
          message: 'Customer ID is required for paid subscriptions',
        },
      },
      subscriberId: {
        type: String,
        validate: {
          validator: function (this: any, value: string | undefined) {
            const parent = this && typeof this.parent === 'function' ? this.parent() : null;
            if (!parent || parent.planName === 'essential') {
              return true;
            }
            return value !== undefined && value !== null && value !== '';
          },
          message: 'Subscriber ID is required for paid subscriptions',
        },
      },
      provider: {
        type: String,
        enum: ['stripe', 'paypal', 'none'], // the app subscription never uses Paystack
        required: true,
        default: 'none',
      },
      planId: { type: String, required: true },
      planLookUpKey: { type: String },
      seatItemId: { type: String },
      cardLast4: { type: String },
      cardBrand: { type: String },
    },
    customPriceInCents: { type: Number },
    resourceTracker: {
      propertyCount: { type: Number, default: 0 },
      unitCount: { type: Number, default: 0 },
      seatCount: { type: Number, default: 0 },
    },
    seats: {
      additional: { type: Number, default: 0 },
      additionalCost: { type: Number, default: 0 },
    },
    totalMonthlyPrice: { type: Number, required: true },
    pendingDowngradeAt: { type: Date, index: true },
    manualRecords: {
      countThisPeriod: { type: Number, default: 0 },
      periodStart: { type: Date, default: Date.now },
      unbilledOverageCents: { type: Number, default: 0 },
    },
    reportGenerationUsage: {
      countThisPeriod: { type: Number, default: 0 },
      periodStart: { type: Date, default: Date.now },
    },
    smsUsage: {
      lastResetAt: { type: Date },
      countThisPeriod: { type: Number, default: 0 },
      periodStart: { type: Date, default: Date.now },
      notifiedAt80: { type: Boolean, default: false },
      notifiedAt100: { type: Boolean, default: false },
    },
    canceledAt: { type: Date },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true, getters: true },
    toObject: { virtuals: true, getters: true },
  }
);

SubscriptionSchema.index({ status: 1, planName: 1 });
SubscriptionSchema.index({ pendingDowngradeAt: 1, status: 1 });

const SubscriptionModel = model<ISubscriptionDocument>('Subscription', SubscriptionSchema);
SubscriptionModel.cleanIndexes();
export default SubscriptionModel;
