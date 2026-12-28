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

/**
 * Billing kinds each category allows; the first is the default. Flat services (cleaning,
 * security, waste, estate upkeep) are always fixed, diesel spend varies, and utilities are
 * metered or shared as a variable cost. "other" stays open.
 */
export const FACILITY_CATEGORY_KINDS: Record<FacilityCategory, FacilityItemKind[]> = {
  [FacilityCategory.MAINTENANCE]: [FacilityItemKind.FIXED],
  [FacilityCategory.CLEANING]: [FacilityItemKind.FIXED],
  [FacilityCategory.SECURITY]: [FacilityItemKind.FIXED],
  [FacilityCategory.WASTE]: [FacilityItemKind.FIXED],
  [FacilityCategory.DIESEL]: [FacilityItemKind.VARIABLE],
  [FacilityCategory.WATER]: [FacilityItemKind.METERED, FacilityItemKind.VARIABLE],
  [FacilityCategory.POWER]: [FacilityItemKind.METERED, FacilityItemKind.VARIABLE],
  [FacilityCategory.GAS]: [FacilityItemKind.METERED, FacilityItemKind.VARIABLE],
  [FacilityCategory.OTHER]: [
    FacilityItemKind.FIXED,
    FacilityItemKind.VARIABLE,
    FacilityItemKind.METERED,
  ],
};

export const isKindAllowedForCategory = (category: string, kind: string): boolean =>
  (FACILITY_CATEGORY_KINDS[category as FacilityCategory] ?? []).includes(kind as FacilityItemKind);

export enum FacilityBillingFrequency {
  QUARTERLY = 'quarterly',
  ANNUAL = 'annual',
}

/** Who a wallet belongs to: a tenant through their lease, or an external unit owner. */
export enum FacilityAccountType {
  OWNER = 'owner',
  LEASE = 'lease',
}

export interface IFacilityLedgerEntry {
  meterReading?: IFacilityMeterReading;
  sourcePaymentId?: Types.ObjectId;
  sourceExpenseId?: Types.ObjectId;
  accountType: FacilityAccountType;
  category?: FacilityCategory;
  createdBy?: Types.ObjectId;
  propertyId: Types.ObjectId;
  // Set for lease wallets only
  leaseId?: Types.ObjectId;
  unitId?: Types.ObjectId;
  type: FacilityEntryType;
  deletedAt?: Date | null;
  // Profile of the person billed: the lease's primary tenant, or the unit owner
  tenant: Types.ObjectId;
  // Signed: positive adds to the balance, negative takes from it
  amountInCents: number;
  description: string;
  // Start of the billing period for automatic fixed-item charges (prevents double charging)
  periodStart?: Date;
  // The wallet this row belongs to: the lease's luid, or the owner wallet's id (unitOwner.facility.accountId)
  accountId: string;
  // Which property facility item this row is for (missing for top-ups/adjustments/refunds)
  itemKey?: string;
  // Groups entries created together (one charge batch / one meter-reading round) for edit/replace
  batchId?: string;
  currency: string;
  reason?: string;
  fleuid: string;
  cuid: string;
}

/**
 * One wallet, whoever holds it. Lease wallets and owner wallets are both turned into this
 * shape so charging, meter readings and balances run through the same code.
 */
export interface IFacilityAccount {
  overrides: { itemKey: string; amountInCents: number }[];
  accountType: FacilityAccountType;
  // How bills are paid (a lease's acceptedPaymentMethod values); shapes payment instructions
  acceptedPaymentMethod?: string;
  // User who gets the bills and alerts: the lease's tenant or the unit owner
  billedUserId: Types.ObjectId;
  propertyId: Types.ObjectId;
  unitNumber: string | null;
  leaseId?: Types.ObjectId;
  settledAt?: Date | null;
  unitId?: Types.ObjectId;
  // Billing periods are counted from this date (lease start, or owner enrolment)
  periodAnchorDate: Date;
  accountId: string;
  currency: string;
  // Owner wallets only: the unit's public id, for staff links
  puid?: string;
  cuid: string;
}

/** An external owner's unit opts into the property's wallet, like a lease does. */
export interface IUnitOwnerFacilitySettings {
  overrides: { itemKey: string; amountInCents: number }[];
  // Same values as a lease's acceptedPaymentMethod; decides the payment instructions shown
  acceptedPaymentMethod?: string;
  // e.g. bank details for transfers, shown on the owner's bills (like a lease's instructions)
  paymentInstructions?: string;
  // This owner's wallet id, new for every enrolment so a later owner starts with a fresh wallet
  accountId?: string | null;
  enrolledAt?: Date | null;
  settledAt?: Date | null;
  enabled: boolean;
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

/** 'settled' — a closed wallet refunded at move-out (lease views only) */
export type FacilityBalanceStatus = 'healthy' | 'low' | 'owing' | 'settled';
