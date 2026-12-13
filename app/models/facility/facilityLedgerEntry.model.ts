import { Schema, model } from 'mongoose';
import { generateShortUID } from '@utils/index';
import {
  IFacilityLedgerEntryDocument,
  FacilityAccountType,
  FacilityEntryType,
  FacilityCategory,
} from '@interfaces/facility.interface';

/**
 * One row per movement of facility-wallet money. The balance of a wallet (a lease, or an
 * owned unit) is the sum of its non-deleted rows — there is no stored balance to drift.
 */
const FacilityLedgerEntrySchema = new Schema<IFacilityLedgerEntryDocument>(
  {
    fleuid: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
      default: () => generateShortUID(),
    },
    cuid: { type: String, required: true, immutable: true },
    propertyId: { type: Schema.Types.ObjectId, ref: 'Property', required: true },
    unitId: { type: Schema.Types.ObjectId, ref: 'PropertyUnit', default: null },
    leaseId: {
      type: Schema.Types.ObjectId,
      ref: 'Lease',
      required: function (this: IFacilityLedgerEntryDocument) {
        return this.accountType === FacilityAccountType.LEASE;
      },
    },
    accountType: { type: String, enum: Object.values(FacilityAccountType), required: true },
    accountId: { type: String, required: true },
    tenant: { type: Schema.Types.ObjectId, ref: 'Profile', required: true },
    type: { type: String, enum: Object.values(FacilityEntryType), required: true },
    category: { type: String, enum: Object.values(FacilityCategory) },
    itemKey: { type: String },
    amountInCents: {
      type: Number,
      required: true,
      validate: {
        validator: Number.isInteger,
        message: 'Amount must be a whole number of cents',
      },
    },
    currency: { type: String, required: true, uppercase: true, trim: true },
    description: { type: String, required: true, trim: true, maxlength: 300 },
    reason: { type: String, trim: true, maxlength: 500 },
    periodStart: { type: Date },
    batchId: { type: String },
    sourcePaymentId: { type: Schema.Types.ObjectId, ref: 'Payment' },
    sourceExpenseId: { type: Schema.Types.ObjectId, ref: 'Expense' },
    meterReading: {
      previousReading: { type: Number, min: 0 },
      currentReading: { type: Number, min: 0 },
      usage: { type: Number, min: 0 },
      ratePerUnitInCents: { type: Number, min: 0 },
      unitLabel: { type: String, trim: true, maxlength: 20 },
      meterReset: { type: Boolean },
      aiSuggestedReading: { type: Number, default: undefined },
      photo: {
        key: { type: String },
        _id: false,
      },
      _id: false,
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

FacilityLedgerEntrySchema.index({ cuid: 1, accountId: 1, deletedAt: 1, createdAt: -1 });
FacilityLedgerEntrySchema.index({ cuid: 1, propertyId: 1, deletedAt: 1, createdAt: -1 });
FacilityLedgerEntrySchema.index({ cuid: 1, batchId: 1 });

// A paid top-up can only be credited once, even if the payment webhook is delivered twice
FacilityLedgerEntrySchema.index(
  { sourcePaymentId: 1, type: 1 },
  { unique: true, partialFilterExpression: { sourcePaymentId: { $exists: true } } }
);

// A fixed item is charged at most once per wallet per billing period, even if the cron re-runs.
// Only the cron's fixed charges set periodStart; manager batches (which can be deleted) don't.
FacilityLedgerEntrySchema.index(
  { accountId: 1, itemKey: 1, periodStart: 1 },
  { unique: true, partialFilterExpression: { periodStart: { $exists: true } } }
);

// One settle-up refund per wallet, so two settle requests at once can't both pay out
FacilityLedgerEntrySchema.index(
  { accountId: 1, type: 1 },
  { unique: true, partialFilterExpression: { type: FacilityEntryType.REFUND } }
);

const FacilityLedgerEntry = model<IFacilityLedgerEntryDocument>(
  'FacilityLedgerEntry',
  FacilityLedgerEntrySchema,
  'facility_ledger_entries'
);

export default FacilityLedgerEntry;
