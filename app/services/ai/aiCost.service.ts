import { RedisService } from '@database/index';
import { BaseCache } from '@caching/base.cache';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { PlanName } from '@interfaces/subscription.interface';
import { subscriptionPlanConfig } from '@services/subscription/subscription_plans.config';

interface CostRecord {
  breakdown: Record<string, number>;
  analysisCount: number;
  totalCostUSD: number;
  month: string;
  cuid: string;
}

// Warn in the logs once a client has used this share of its plan's monthly budget
const ALERT_THRESHOLD_PERCENT = 80;

const KEY_PREFIX = 'ai-cost';

/**
 * Tracks estimated Anthropic spend per client per calendar month in Redis
 * (`ai-cost:{cuid}:{YYYY-MM}`). The budget comes from the client's plan
 * (`limits.aiMonthlyBudgetUSD` in platform.config.json); linked accounts use
 * the plan of the subscription they share.
 */
export class AICostService extends BaseCache {
  private readonly subscriptionDAO: SubscriptionDAO;

  constructor({
    redisService,
    subscriptionDAO,
  }: {
    redisService: RedisService;
    subscriptionDAO: SubscriptionDAO;
  }) {
    super({ redisService });
    this.subscriptionDAO = subscriptionDAO;
  }

  async canAnalyze(cuid: string): Promise<{ allowed: boolean; reason?: string }> {
    const [record, budgetUSD] = await Promise.all([
      this.getMonthlyRecord(cuid),
      this.getMonthlyBudgetUSD(cuid),
    ]);

    if (record.totalCostUSD >= budgetUSD) {
      return {
        allowed: false,
        reason: `Monthly AI budget exhausted ($${record.totalCostUSD.toFixed(2)} / $${budgetUSD})`,
      };
    }

    return { allowed: true };
  }

  /** The client's plan budget; 0 (no AI) when the client has no subscription. */
  async getMonthlyBudgetUSD(cuid: string): Promise<number> {
    const subscription = await this.subscriptionDAO.findFirst({ cuid }, undefined, { planName: 1 });
    if (!subscription?.planName) return 0;
    return subscriptionPlanConfig.getAIMonthlyBudgetUSD(subscription.planName as PlanName);
  }

  async recordCost(
    cuid: string,
    feature: string,
    costUSD: number,
    inputTokens: number,
    outputTokens: number
  ): Promise<void> {
    try {
      const record = await this.getMonthlyRecord(cuid);

      record.totalCostUSD += costUSD;
      record.analysisCount += 1;
      record.breakdown[feature] = (record.breakdown[feature] || 0) + costUSD;

      const ttl = this.getMonthEndTTL();
      await this.setItem(this.getKey(cuid), this.serialize(record), ttl);

      const budgetUSD = await this.getMonthlyBudgetUSD(cuid);
      const usagePercent = budgetUSD > 0 ? (record.totalCostUSD / budgetUSD) * 100 : 100;

      this.log.info(
        { cuid, feature, costUSD, inputTokens, outputTokens, monthlyTotal: record.totalCostUSD },
        'AI cost recorded'
      );

      if (usagePercent >= ALERT_THRESHOLD_PERCENT) {
        this.log.warn(
          { cuid, feature, usagePercent: usagePercent.toFixed(1), totalCost: record.totalCostUSD },
          'AI budget threshold reached'
        );
      }
    } catch (error) {
      this.log.error({ error, cuid, feature }, 'Failed to record AI cost — non-blocking');
    }
  }

  async getUsage(cuid: string): Promise<{ budgetUSD: number; usagePercent: number } & CostRecord> {
    const [record, budgetUSD] = await Promise.all([
      this.getMonthlyRecord(cuid),
      this.getMonthlyBudgetUSD(cuid),
    ]);
    return {
      ...record,
      budgetUSD,
      usagePercent: budgetUSD > 0 ? (record.totalCostUSD / budgetUSD) * 100 : 0,
    };
  }

  private getKey(cuid: string): string {
    const month = new Date().toISOString().slice(0, 7);
    return `${KEY_PREFIX}:${cuid}:${month}`;
  }

  private getMonthEndTTL(): number {
    const now = new Date();
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return Math.ceil((endOfMonth.getTime() - now.getTime()) / 1000);
  }

  private async getMonthlyRecord(cuid: string): Promise<CostRecord> {
    const result = await this.getItem<CostRecord>(this.getKey(cuid));
    if (result.success && result.data) {
      return result.data;
    }

    return {
      cuid,
      month: new Date().toISOString().slice(0, 7),
      totalCostUSD: 0,
      analysisCount: 0,
      breakdown: {},
    };
  }
}
