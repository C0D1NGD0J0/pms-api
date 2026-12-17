import * as fs from 'fs';
import * as path from 'path';
import { FinancialCalculator } from '@utils/financial';
import { ISubscriptionPlansConfig, PlanName } from '@interfaces/subscription.interface';

export {
  UNLIMITED_PLAN_LIMIT,
  isWithinLimit,
  remainingFor,
  isUnlimited,
  overageFor,
} from '@utils/planLimits.utils';

const CONFIG_PATH = path.join(__dirname, 'platform.config.json');
let platformConfig: any;

try {
  const configData = fs.readFileSync(CONFIG_PATH, 'utf-8');
  platformConfig = JSON.parse(configData);
} catch (error) {
  console.error('Failed to load platform.config.json:', error);
  throw new Error('Platform configuration file not found or invalid');
}

/**
 * Derive annual pricing from monthly pricing and `annualDiscountPercent`
 * (0 = no discount, 20 = 20% off 12x monthly). Applies to the base price and
 * every currency entry so the discount is set in one place.
 */
function applyAnnualDiscount(plans: Record<string, any>, discountPercent: number): void {
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent >= 100) {
    throw new Error(`Invalid annualDiscountPercent: ${discountPercent}`);
  }
  const toAnnual = (monthlyCents: number) =>
    FinancialCalculator.annualFromMonthly(monthlyCents, discountPercent);

  for (const config of Object.values(plans)) {
    const { monthly, annual } = config.pricing ?? {};
    if (!monthly || !annual) continue;

    annual.priceInCents = toAnnual(monthly.priceInCents);
    annual.savingsPercent = monthly.priceInCents > 0 ? discountPercent : 0;
    for (const [currency, monthlyCurrency] of Object.entries<any>(monthly.currencies ?? {})) {
      if (annual.currencies?.[currency]) {
        annual.currencies[currency].priceInCents = toAnnual(monthlyCurrency.priceInCents);
      }
    }
  }
}

/**
 * Override price IDs from environment variables.
 * Pattern: STRIPE_PRICE_{PLAN}_{INTERVAL}_{CURRENCY}
 * e.g. STRIPE_PRICE_GROWTH_MONTHLY_CAD=price_live_xxx
 * Falls back to whatever is in platform.config.json if env var is not set.
 */
function applyEnvPriceOverrides(plans: Record<string, any>): void {
  for (const [planName, config] of Object.entries(plans)) {
    for (const interval of ['monthly', 'annual'] as const) {
      const pricing = config.pricing?.[interval];
      if (!pricing?.currencies) continue;

      for (const currency of Object.keys(pricing.currencies)) {
        const envKey = `STRIPE_PRICE_${planName.toUpperCase()}_${interval.toUpperCase()}_${currency.toUpperCase()}`;
        const envVal = process.env[envKey];
        if (envVal) {
          pricing.currencies[currency].priceId = envVal;
        }
      }
    }
  }
}

applyEnvPriceOverrides(platformConfig.subscriptionPlans);
applyAnnualDiscount(platformConfig.subscriptionPlans, platformConfig.annualDiscountPercent ?? 0);

const PLAN_CONFIGS: Record<PlanName, ISubscriptionPlansConfig> = platformConfig.subscriptionPlans;

export type SubscriptionPlanName = keyof typeof PLAN_CONFIGS;

/**
 * Subscription Plan Configuration Manager
 */
export class SubscriptionPlanConfig {
  private static instance: SubscriptionPlanConfig;
  private configs: Record<PlanName, ISubscriptionPlansConfig>;

  private constructor() {
    this.configs = PLAN_CONFIGS;
  }

  public static getInstance(): SubscriptionPlanConfig {
    if (!SubscriptionPlanConfig.instance) {
      SubscriptionPlanConfig.instance = new SubscriptionPlanConfig();
    }
    return SubscriptionPlanConfig.instance;
  }

  public getConfig(planName: PlanName): ISubscriptionPlansConfig {
    const config = this.configs[planName];
    if (!config) {
      throw new Error(`Invalid plan name: ${planName}`);
    }
    return config;
  }

  public getAllPlans(): PlanName[] {
    return Object.keys(this.configs) as PlanName[];
  }

  public canAddSeat(
    currentSeats: number,
    additionalSeatsCount: number,
    planName: PlanName
  ): boolean {
    const config = this.getConfig(planName);
    const totalAllowedSeats =
      config.seatPricing.includedSeats +
      (config.seatPricing.maxAdditionalSeats === -1
        ? Infinity
        : config.seatPricing.maxAdditionalSeats);

    return currentSeats + additionalSeatsCount <= totalAllowedSeats;
  }

  public canPurchaseAdditionalSeats(additionalSeatsCount: number, planName: PlanName): boolean {
    const config = this.getConfig(planName);
    if (config.seatPricing.additionalSeatPriceCents === 0) return false; // Can't buy more
    if (config.seatPricing.maxAdditionalSeats === -1) return true; // Unlimited
    return additionalSeatsCount < config.seatPricing.maxAdditionalSeats;
  }

  public calculatePrice(
    planName: PlanName,
    billingInterval: 'monthly' | 'annual' = 'monthly',
    additionalSeatsCount: number = 0,
    customPriceInCents?: number
  ): number {
    const config = this.getConfig(planName);

    // For Enterprise with custom pricing, use that instead of base price
    const basePrice =
      config.isCustomPricing && customPriceInCents
        ? customPriceInCents
        : config.pricing[billingInterval].priceInCents;

    const additionalSeatsCost = this.calculateAdditionalSeatsCost(planName, additionalSeatsCount);

    return basePrice + additionalSeatsCost;
  }

  public calculateAdditionalSeatsCost(planName: PlanName, additionalSeatsCount: number): number {
    const config = this.getConfig(planName);
    return FinancialCalculator.seatCost(
      additionalSeatsCount,
      config.seatPricing.additionalSeatPriceCents
    );
  }

  public canAddProperty(currentProperties: number, planName: PlanName): boolean {
    const config = this.getConfig(planName);
    if (config.limits.maxProperties === -1) return true; // unlimited
    return currentProperties < config.limits.maxProperties;
  }

  public canAddUnit(currentUnits: number, planName: PlanName): boolean {
    const config = this.getConfig(planName);
    if (config.limits.maxUnits === -1) return true; // unlimited
    return currentUnits < config.limits.maxUnits;
  }
  public canAddVendor(): boolean {
    return true;
  }

  public hasFeature(
    planName: PlanName,
    feature: keyof ISubscriptionPlansConfig['features']
  ): boolean {
    const config = this.getConfig(planName);
    return config.features[feature] === true;
  }

  /** The plan's platform fee rate; the same for Stripe and Paystack accounts. */
  public getTransactionFeePercent(planName: PlanName): number {
    const config = this.getConfig(planName);
    return config.transactionFeePercent;
  }

  public getAchPercentRate(): number {
    return platformConfig.achPercentRate ?? 1.75;
  }

  /** Max ACH application fee per payment in cents, whoever pays it, or null when uncapped. */
  public getAchFeeCapCents(): number | null {
    return platformConfig.achFeeCapCents ?? null;
  }

  /**
   * Instant payout pricing for display. Stripe charges the actual fee (Platform Pricing Tool),
   * so payout amounts always come from Stripe's balance, never from these numbers.
   */
  public getInstantPayoutPricing(): { percentRate: number; minFeeCents: number } {
    return {
      percentRate: platformConfig.instantPayout?.percentRate ?? 2.5,
      minFeeCents: platformConfig.instantPayout?.minFeeCents ?? 100,
    };
  }

  public getAnnualDiscountPercent(): number {
    return platformConfig.annualDiscountPercent ?? 0;
  }

  public calculateAchApplicationFee(amountInCents: number): number {
    const fee = FinancialCalculator.percentOf(amountInCents, this.getAchPercentRate());
    const cap = this.getAchFeeCapCents();
    return cap != null ? Math.min(fee, cap) : fee;
  }

  /**
   * Splits a rent amount into the platform's application fee, the estimated gateway cost,
   * and what the platform nets (which can be negative).
   */
  public calculateRentFees(
    totalAmount: number,
    transactionFeePercent: number,
    provider: string = 'stripe',
    paymentMethodType?: string
  ): {
    baseAmount: number;
    applicationFee: number;
    gatewayProcessingFee: number;
    platformNetRevenue: number;
  } {
    const { applicationFee, gatewayFee, platformRevenue } = FinancialCalculator.applicationFeeSplit(
      totalAmount,
      transactionFeePercent,
      (amount) => this.calculatePaymentGatewayFee(amount, provider, paymentMethodType)
    );

    return {
      baseAmount: totalAmount,
      gatewayProcessingFee: gatewayFee,
      platformNetRevenue: platformRevenue,
      applicationFee,
    };
  }

  public getFormattedPrice(
    planName: PlanName,
    billingInterval: 'monthly' | 'annual' = 'monthly'
  ): string {
    const config = this.getConfig(planName);
    const priceInCents = config.pricing[billingInterval].priceInCents;
    if (priceInCents === 0) return 'Free';
    return `$${FinancialCalculator.centsToDisplay(priceInCents)}`;
  }

  public getSeatLimit(planName: PlanName): number {
    const config = this.getConfig(planName);
    if (config.seatPricing.maxAdditionalSeats === -1) return -1; // unlimited
    return config.seatPricing.includedSeats + config.seatPricing.maxAdditionalSeats;
  }

  /**
   * Get included seats for a plan
   */
  public getIncludedSeats(planName: PlanName): number {
    const config = this.getConfig(planName);
    return config.seatPricing.includedSeats;
  }

  /**
   * Get additional seat price for a plan
   */
  public getAdditionalSeatPrice(planName: PlanName): number {
    const config = this.getConfig(planName);
    return config.seatPricing.additionalSeatPriceCents;
  }

  /**
   * Get property limit for a plan
   */
  public getPropertyLimit(planName: PlanName): number {
    const config = this.getConfig(planName);
    return config.limits.maxProperties;
  }

  /**
   * Get unit limit for a plan
   */
  public getUnitLimit(planName: PlanName): number {
    const config = this.getConfig(planName);
    return config.limits.maxUnits;
  }

  /**
   * Get display name for a plan
   */
  public getDisplayName(planName: PlanName): string {
    const config = this.getConfig(planName);
    return config.name;
  }

  public getFeatureListWithLimits(planName: PlanName): string[] {
    const config = this.getConfig(planName);
    const features: string[] = [];

    // Add limits as first feature
    const propertiesText =
      config.limits.maxProperties === -1 ? 'Unlimited' : `Up to ${config.limits.maxProperties}`;
    const unitsText = config.limits.maxUnits === -1 ? 'unlimited' : config.limits.maxUnits;
    features.push(`${propertiesText} properties & ${unitsText} units`);

    // Add team members as second feature
    features.push(`Up to ${config.seatPricing.includedSeats} team members`);

    // Add transaction fee
    features.push(`${config.transactionFeePercent}% transaction fee`);

    // Add the custom feature list
    features.push(...config.featureList);

    return features;
  }

  public getCompleteFeatureList(planName: PlanName): {
    enabled: string[];
    disabled: string[];
  } {
    const config = this.getConfig(planName);
    return {
      enabled: this.getFeatureListWithLimits(planName),
      disabled: config.disabledFeatures || [],
    };
  }

  /**
   * Resolve planName from a Stripe price lookup_key (e.g. "portfolio_monthly_price" → "portfolio").
   * Lookup keys are set in the Stripe dashboard and always start with the plan name.
   */
  public resolvePlanByLookupKey(lookupKey: string): PlanName | null {
    if (!lookupKey) return null;
    const key = lookupKey.toLowerCase();
    for (const planName of Object.keys(this.configs)) {
      if (key.startsWith(planName)) {
        return planName as PlanName;
      }
    }
    return null;
  }

  /**
   * Get payment gateway processing fees
   * @param provider - Payment gateway provider (e.g., 'stripe', 'paystack', 'paypal')
   * @returns Processing fees configuration
   *
   * NOTE: This is an estimate. Actual fees should be fetched from gateway API
   * after payment (e.g., Stripe Balance Transaction) and updated via webhook.
   */
  public getPaymentGatewayFees(provider: string = 'stripe'): {
    percentRate: number;
    fixedFeeCents: number;
    description: string;
  } {
    const gateway = platformConfig.paymentGateways[provider];
    if (!gateway) {
      throw new Error(`Payment gateway not found: ${provider}`);
    }

    return gateway.processingFee;
  }

  /**
   * Calculate payment gateway processing fee (ESTIMATION ONLY)
   * @param amountInCents - Transaction amount in cents
   * @param provider - Payment gateway provider ('stripe', 'paystack', 'paypal')
   * @param paymentMethodType - 'auto-debit' for ACH/ACSS bank debit, anything else uses card rate
   * @returns Estimated processing fee in cents
   *
   * IMPORTANT: This is an ESTIMATE for budgeting purposes.
   * Actual fees vary by card type, country, etc.
   * Update payment record with actual fees from gateway API after payment succeeds.
   */
  public calculatePaymentGatewayFee(
    amountInCents: number,
    provider: string = 'stripe',
    paymentMethodType?: string
  ): number {
    const gateway = platformConfig.paymentGateways[provider];
    if (!gateway) {
      throw new Error(`Payment gateway not found: ${provider}`);
    }
    const isAch = paymentMethodType === 'auto-debit';
    // Providers without a bank-debit rate (Paystack) use their card rate
    const fees = (isAch && gateway.acssProcessingFee) || gateway.processingFee;
    const isFixedFeeWaived =
      fees.fixedFeeWaivedBelowCents != null && amountInCents < fees.fixedFeeWaivedBelowCents;
    return FinancialCalculator.gatewayFee(
      amountInCents,
      fees.percentRate,
      isFixedFeeWaived ? 0 : fees.fixedFeeCents,
      fees.maxFeeCents
    );
  }

  /**
   * Get all active payment gateways
   */
  public getActivePaymentGateways(): string[] {
    return Object.keys(platformConfig.paymentGateways).filter(
      (key) => platformConfig.paymentGateways[key].isActive
    );
  }

  /**
   * Free manual payment records allowed per billing period for a given plan.
   * Falls back to the top-level manualPaymentRecords.freeQuotaPerPeriod if the
   * plan does not define its own quota.
   */
  public getReportLimits(planName: PlanName): {
    maxReportsPerMonth: number;
    maxReportSections: number;
    maxReportEmails: number;
  } {
    const config = this.getConfig(planName);
    return {
      maxReportsPerMonth: config.limits.maxReportsPerMonth ?? 0,
      maxReportSections: config.limits.maxReportSections ?? 0,
      maxReportEmails: config.limits.maxReportEmails ?? 0,
    };
  }

  /** Estimated Anthropic spend (USD) a client on this plan may use per calendar month. */
  public getAIMonthlyBudgetUSD(planName: PlanName): number {
    return this.getConfig(planName).limits.aiMonthlyBudgetUSD ?? 0;
  }

  public getManualRecordQuota(planName: PlanName): number {
    const config = this.getConfig(planName);
    return (
      config.limits.manualRecordQuota ??
      platformConfig.manualPaymentRecords?.freeQuotaPerPeriod ??
      25
    );
  }

  /**
   * Per-record fee (in cents) charged when a PM exceeds the free quota.
   */
  public getManualRecordOverageFeeCents(): number {
    return platformConfig.manualPaymentRecords?.overageFeeCents ?? 95;
  }

  /**
   * Get payment gateway config
   */
  public getPaymentGatewayConfig(provider: string) {
    const gateway = platformConfig.paymentGateways[provider];
    if (!gateway) {
      throw new Error(`Payment gateway not found: ${provider}`);
    }
    return gateway;
  }
  public isDowngrade(fromPlan: PlanName, toPlan: PlanName): boolean {
    return this.getConfig(toPlan).displayOrder < this.getConfig(fromPlan).displayOrder;
  }

  public validateDowngradeLimits(
    toPlan: PlanName,
    currentUsage: { seats: number; properties: number; units: number }
  ): string[] {
    const config = this.getConfig(toPlan);
    const violations: string[] = [];

    const maxSeats =
      config.seatPricing.includedSeats +
      (config.seatPricing.maxAdditionalSeats === -1
        ? Infinity
        : config.seatPricing.maxAdditionalSeats);
    if (currentUsage.seats > maxSeats) {
      violations.push(`${currentUsage.seats} team members (limit: ${maxSeats})`);
    }

    if (
      config.limits.maxProperties !== -1 &&
      currentUsage.properties > config.limits.maxProperties
    ) {
      violations.push(
        `${currentUsage.properties} properties (limit: ${config.limits.maxProperties})`
      );
    }

    if (config.limits.maxUnits !== -1 && currentUsage.units > config.limits.maxUnits) {
      violations.push(`${currentUsage.units} units (limit: ${config.limits.maxUnits})`);
    }

    return violations;
  }
}

export const subscriptionPlanConfig = SubscriptionPlanConfig.getInstance();
