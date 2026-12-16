import { AICostService } from '@services/ai/aiCost.service';
import { subscriptionPlanConfig } from '@services/subscription/subscription_plans.config';

const CUID = 'CLIENT000001';

function makeService(planName: string | null, spentUSD = 0) {
  const subscriptionDAO = {
    findFirst: jest.fn().mockResolvedValue(planName ? { planName } : null),
  };
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const service = new AICostService({
    redisService: { client: {}, log } as any,
    subscriptionDAO: subscriptionDAO as any,
  });
  const record = {
    cuid: CUID,
    month: new Date().toISOString().slice(0, 7),
    totalCostUSD: spentUSD,
    analysisCount: 1,
    breakdown: {},
  };
  jest.spyOn(service as any, 'getItem').mockResolvedValue({ success: true, data: record });
  jest.spyOn(service as any, 'setItem').mockResolvedValue({ success: true });
  return { service, subscriptionDAO, log };
}

describe('AICostService — monthly budget per plan', () => {
  it('reads the budget from the client plan in platform.config.json', async () => {
    const { service, subscriptionDAO } = makeService('portfolio');

    await expect(service.getMonthlyBudgetUSD(CUID)).resolves.toBe(
      subscriptionPlanConfig.getAIMonthlyBudgetUSD('portfolio')
    );
    // Linked accounts are resolved by subscriptionDAO.findFirst ({ cuid } → shared subscription)
    expect(subscriptionDAO.findFirst).toHaveBeenCalledWith({ cuid: CUID }, undefined, {
      planName: 1,
    });
  });

  it('gives bigger plans a bigger budget', () => {
    const growth = subscriptionPlanConfig.getAIMonthlyBudgetUSD('growth');
    const portfolio = subscriptionPlanConfig.getAIMonthlyBudgetUSD('portfolio');
    const enterprise = subscriptionPlanConfig.getAIMonthlyBudgetUSD('enterprise');

    expect(subscriptionPlanConfig.getAIMonthlyBudgetUSD('essential')).toBe(0);
    expect(growth).toBeGreaterThan(0);
    expect(portfolio).toBeGreaterThan(growth);
    expect(enterprise).toBeGreaterThan(portfolio);
  });

  it('allows calls under the plan budget and blocks them once it is reached', async () => {
    const budget = subscriptionPlanConfig.getAIMonthlyBudgetUSD('growth');

    await expect(makeService('growth', budget - 1).service.canAnalyze(CUID)).resolves.toEqual({
      allowed: true,
    });
    const blocked = await makeService('growth', budget).service.canAnalyze(CUID);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain(`$${budget}`);
  });

  it('blocks AI for clients without a subscription', async () => {
    const result = await makeService(null, 0).service.canAnalyze(CUID);
    expect(result.allowed).toBe(false);
  });

  it('reports usage against the plan budget', async () => {
    const budget = subscriptionPlanConfig.getAIMonthlyBudgetUSD('enterprise');
    const usage = await makeService('enterprise', budget / 2).service.getUsage(CUID);

    expect(usage.budgetUSD).toBe(budget);
    expect(usage.usagePercent).toBe(50);
  });

  it('warns once spending passes 80% of the plan budget', async () => {
    const budget = subscriptionPlanConfig.getAIMonthlyBudgetUSD('portfolio');
    const { service, log } = makeService('portfolio', budget * 0.8);

    await service.recordCost(CUID, 'maintenanceTriage', 0.01, 100, 50);

    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ cuid: CUID }),
      'AI budget threshold reached'
    );
  });
});
