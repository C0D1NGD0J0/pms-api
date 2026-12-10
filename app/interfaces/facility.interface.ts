import { Document, Types } from 'mongoose';

export enum FacilityCategory {
  MAINTENANCE = 'maintenance',
  CLEANING = 'cleaning',
  SECURITY = 'security',
  DIESEL = 'diesel',
  POWER = 'power',
  WATER = 'water',
  WASTE = 'waste',
  OTHER = 'other',
  GAS = 'gas',
}

/**
 * topup      — tenant paid money in (+), always linked to a paid facility_topup Payment
 * charge     — money spent on the tenant's behalf (−): fixed item, staff-entered, or meter reading
 * adjustment — manager correction (+ or −) with a required reason
 * refund     — balance paid back to the tenant at move-out (−)
 */
export enum FacilityEntryType {
  ADJUSTMENT = 'adjustment',
  REFUND = 'refund',
  CHARGE = 'charge',
  TOPUP = 'topup',
}

/**
 * fixed    — same amount charged automatically every period (security, cleaning, waste)
 * variable — expected amount; real charges are typed in by staff (diesel bought, repairs)
 * metered  — charged from meter readings: usage × ratePerUnitInCents
 */
export enum FacilityItemKind {
  VARIABLE = 'variable',
  METERED = 'metered',
  FIXED = 'fixed',
}

export enum FacilityBillingFrequency {
  QUARTERLY = 'quarterly',
  ANNUAL = 'annual',
}

export interface IFacilityLedgerEntry {
  meterReading?: IFacilityMeterReading;
  sourcePaymentId?: Types.ObjectId;
  sourceExpenseId?: Types.ObjectId;
  category?: FacilityCategory;
  createdBy?: Types.ObjectId;
  propertyId: Types.ObjectId;
  unitId?: Types.ObjectId;
  leaseId: Types.ObjectId;
  type: FacilityEntryType;
  deletedAt?: Date | null;
  // Profile of the primary tenant on the lease
  tenant: Types.ObjectId;
  // Signed: positive adds to the balance, negative takes from it
  amountInCents: number;
  description: string;
  // Start of the billing period for automatic fixed-item charges (prevents double charging)
  periodStart?: Date;
  // Which property facility item this row is for (missing for top-ups/adjustments/refunds)
  itemKey?: string;
  // Groups entries created together (one charge batch / one meter-reading round) for edit/replace
  batchId?: string;
  currency: string;
  reason?: string;
  fleuid: string;
  cuid: string;
}

export interface IFacilityMeterReading {
  // Photo of the meter, the tenant-visible proof for this charge
  photo?: { key: string; url?: string };
  // What AI read from the photo, kept next to the confirmed value as an audit trail
  aiSuggestedReading?: number | null;
  ratePerUnitInCents: number;
  previousReading: number;
  currentReading: number;
  meterReset?: boolean;
  unitLabel: string;
  usage: number;
}

/** One facility a property bills for, e.g. "Diesel", "Security", "Borehole water". */
export interface IFacilityItem {
  meter?: { unitLabel: string; ratePerUnitInCents: number };
  category: FacilityCategory;
  kind: FacilityItemKind;
  // fixed: charged each period. variable/metered: expected cost per period, sizes the top-up.
  amountInCents: number;
  name: string;
  // Stable id so lease overrides and ledger rows keep pointing at the right item after edits
  key: string;
}

/**
 * The property owns the facility list, so a new facility (e.g. a borehole) is added once.
 * Changes apply from the next billing period; bills already issued never change.
 */
export interface IPropertyFacilitySettings {
  billingFrequency: FacilityBillingFrequency;
  lowBalanceThresholdInCents: number;
  items: IFacilityItem[];
}

export interface IFacilityLedgerEntryDocument extends IFacilityLedgerEntry, Document {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

/** A lease opts into the property's wallet and may override amounts (e.g. a 3-bed pays more). */
export interface ILeaseFacilitySettings {
  overrides: { itemKey: string; amountInCents: number }[];
  settledAt?: Date | null;
  enabled: boolean;
}

/** Warning codes on an AI meter suggestion; the frontend turns each into a message. */
export type MeterScanWarning =
  | 'unusually_high'
  | 'lower_than_last'
  | 'low_confidence'
  | 'unreadable';

export type FacilityBalanceStatus = 'healthy' | 'low' | 'owing';
