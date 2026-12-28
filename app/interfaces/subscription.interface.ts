import { Document, Types } from 'mongoose';

import { IIdentitySessionStatus } from './client.interface';

export enum ISubscriptionStatus {
  PENDING_PAYMENT = 'pending_payment',
  PAST_DUE = 'past_due',
  INACTIVE = 'inactive',
  ACTIVE = 'active',
}

export enum IPaymentGatewayProvider {
  PAYSTACK = 'paystack',
  STRIPE = 'stripe',
  PAYPAL = 'paypal',
  NONE = 'none',
}

export interface ISubscriptionPlansConfig {
  seatPricing: {
    includedSeats: number;
    additionalSeatPriceCents: number;
    maxAdditionalSeats: number;
    lookUpKey: string;
    lookUpKeys?: {
      monthly: string;
      annual: string;
    };
    stripePrices?: {
      monthly: {
        priceId: string;
        amountInCents: number;
        displayPrice: string;
        lookUpKey: string;
      } | null;
      annual: {
        priceId: string;
        amountInCents: number;
        displayPrice: string;
        lookUpKey: string;
      } | null;
    };
  };
  features: {
    eSignature: boolean;
    maintenanceRequestService: boolean;
    inspectionService: boolean;
    guestPassService: boolean;
    reportingAnalytics: boolean;
    leaseTemplates: boolean;
    vendorManagement: boolean;
    smsService: boolean;
    prioritySupport?: boolean;
    aiTriage: boolean;
    aiInvoiceScanning: boolean;
    aiInspectionAnalysis: boolean;
    aiReportAnalysis?: boolean;
    expenseTracking: boolean;
    whiteLabelling?: boolean;
    facilityWallet?: boolean;
  };
  pricing: {
    monthly: {
      priceId: string;
      priceInCents: number;
      currencies?: Record<string, { priceId: string; priceInCents: number }>;
    };
    annual: {
      priceId: string;
      priceInCents: number;
      savingsPercent: number;
      currencies?: Record<string, { priceId: string; priceInCents: number }>;
    };
  };
  limits: {
    maxUnits: number;
    smsQuota?: number;
    maxVendors: number;
    maxProperties: number;
    manualRecordQuota?: number;
    maxReportsPerMonth?: number;
    maxReportSections?: number;
    maxReportEmails?: number;
    aiMonthlyBudgetUSD?: number;
  };
  transactionFeePercent: number;
  disabledFeatures?: string[];
  isCustomPricing: boolean;
  featuredBadge?: string;
  featureList: string[];
  displayOrder: number;
  description: string;
  isFeatured: boolean;
  planName: PlanName;
  trialDays: number;
  ctaText: string;
  name: string;
}

export interface ISubscriptionPlanUsage {
  verification: {
    isVerified: boolean;
    requiresVerification: boolean;
    gracePeriodExpired: boolean;
    daysRemaining: number | null;
    /** How an unverified account gets verified; null once verified */
    method: 'identity' | 'bank_account' | null;
    /** Where the identity check is: processing while Stripe reviews the document */
    status: IIdentitySessionStatus | null;
    /** Why the last identity check failed (Stripe's last_error.code) */
    lastError: string | null;
    /** When adding properties and inviting users is blocked if still unverified; null once verified */
    deadline: Date | null;
    accountCreatedAt: Date;
  };
  manualRecords: {
    countThisPeriod: number;
    quota: number; // -1 = unlimited
    remaining: number | null; // null when unlimited
    overageFeeCents: number;
    overageCount: number;
    projectedOverageCents: number;
  };
  seatInfo: {
    includedSeats: number;
    additionalSeats: number;
    totalAllowed: number;
    maxAdditionalSeats: number;
    additionalSeatPriceCents: number;
    availableForPurchase: number;
  };
  smsUsage: {
    countThisPeriod: number;
    quota: number;
    remaining: number;
    percentUsed: number;
    resetDate: Date | null;
    enabled: boolean; // derived from smsQuota > 0
  };
  reportGenerationUsage: {
    countThisPeriod: number;
    quota: number; // -1 = unlimited
    remaining: number | null; // null when unlimited
    percentUsed: number;
  };
  plan: {
    name: PlanName;
    status: ISubscriptionStatus;
    billingInterval: 'monthly' | 'annual';
    startDate: Date;
    endDate: Date | null;
  };
  isLimitReached: {
    properties: boolean;
    units: boolean;
    seats: boolean;
  };
  limits: {
    properties: number;
    units: number;
    seats: number;
  };
  usage: {
    properties: number;
    units: number;
    seats: number;
  };
}

export interface ISubscription {
  entitlements: {
    eSignature: boolean;
    maintenanceRequestService: boolean;
    guestPassService: boolean;
    reportingAnalytics: boolean;
    leaseTemplates: boolean;
    vendorManagement: boolean;
    smsService: boolean;
    prioritySupport?: boolean;
    aiTriage: boolean;
    aiInvoiceScanning: boolean;
    inspectionService?: boolean;
    aiInspectionAnalysis?: boolean;
    aiReportAnalysis?: boolean;
    expenseTracking?: boolean;
    whiteLabelling?: boolean;
    facilityWallet?: boolean;
  };
  smsUsage?: {
    countThisPeriod: number;
    periodStart: Date;
    lastResetAt?: Date;
    notifiedAt80: boolean;
    notifiedAt100: boolean;
  };
  manualRecords?: {
    countThisPeriod: number;
    periodStart: Date;
    unbilledOverageCents?: number;
  };
  resourceTracker: {
    propertyCount: number;
    unitCount: number;
    seatCount: number;
  };
  reportGenerationUsage?: {
    countThisPeriod: number;
    periodStart: Date;
  };
  seats: {
    additional: number;
    additionalCost: number;
  };
  billingInterval: 'monthly' | 'annual';
  billing: ISubscriptionBilling;
  status: ISubscriptionStatus;
  customPriceInCents?: number;
  totalMonthlyPrice: number;
  pendingDowngradeAt?: Date;
  client: Types.ObjectId;
  planName: PlanName;
  canceledAt?: Date;
  startDate: Date;
  endDate: Date;
  cuid: string;
}

export interface ISubscriptionEntitlements {
  entitlements: {
    eSignature: boolean;
    maintenanceRequestService: boolean;
    inspectionService: boolean;
    guestPassService: boolean;
    reportingAnalytics: boolean;
    leaseTemplates: boolean;
    vendorManagement: boolean;
    smsService: boolean;
    prioritySupport?: boolean;
    aiTriage: boolean;
    aiInvoiceScanning: boolean;
    aiInspectionAnalysis: boolean;
    aiReportAnalysis?: boolean;
    expenseTracking: boolean;
    whiteLabelling?: boolean;
    facilityWallet?: boolean;
  };
  paymentFlow?: {
    requiresPayment: boolean;
    reason: 'pending_signup' | 'expired' | 'grace_period' | 'past_due' | null;
    gracePeriodEndsAt: Date | null;
    daysUntilDowngrade: number | null;
  };
  plan: {
    name: PlanName;
    status: ISubscriptionStatus;
    billingInterval: 'monthly' | 'annual';
  };
}

export type ISubscriptionPlanResponse = {
  pricing: {
    monthly: {
      priceId: string;
      priceInCents: number;
      displayPrice: string;
      lookUpKey: string | null;
    };
    annual: {
      priceId: string;
      priceInCents: number;
      displayPrice: string;
      savingsPercent: number;
      savingsDisplay: string;
      lookUpKey: string | null;
    };
  };
} & Omit<ISubscriptionPlansConfig, 'pricing' | 'features'>;

export interface ISubscriptionSummary {
  resourceTracker: {
    propertyCount: number;
    unitCount: number;
    seatCount: number;
  };
  billingInterval: 'monthly' | 'annual';
  status: ISubscriptionStatus;
  subscriptionId: string;
  nextBillingDate?: Date;
  planName: PlanName;
  amount: number;
  suid: string;
  cuid: string;
}

export interface ISubscriptionBilling {
  provider: IPaymentGatewayProvider;
  planLookUpKey?: string;
  subscriberId?: string;
  seatItemId?: string;
  customerId: string;
  cardLast4?: string;
  cardBrand?: string;
  planId: string;
}

export interface ISubscriptionDocument extends ISubscription, Document {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  suid: string;
}

export interface IPaymentGateway extends ISubscriptionBilling {
  connectedAccountId?: string;
}

export type PlanName = 'essential' | 'growth' | 'portfolio' | 'enterprise';
