jest.mock('@utils/index', () => ({ httpStatusCodes: { RATE_LIMITER: 429 } }));
jest.mock('@database/redis-setup', () => ({ RedisService: jest.fn() }));

import { shouldSkipRateLimits } from '@shared/middlewares/rateLimiterFactory';

describe('shouldSkipRateLimits', () => {
  const originalEnv = {
    NODE_ENV: process.env.NODE_ENV,
    PERF_TEST_MODE: process.env.PERF_TEST_MODE,
  };

  afterEach(() => {
    process.env.NODE_ENV = originalEnv.NODE_ENV;
    if (originalEnv.PERF_TEST_MODE === undefined) delete process.env.PERF_TEST_MODE;
    else process.env.PERF_TEST_MODE = originalEnv.PERF_TEST_MODE;
  });

  it('skips limits outside production', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.PERF_TEST_MODE;

    expect(shouldSkipRateLimits()).toBe(true);
  });

  it('applies limits in production by default', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.PERF_TEST_MODE;

    expect(shouldSkipRateLimits()).toBe(false);
  });

  it('skips limits in production when PERF_TEST_MODE is true', () => {
    process.env.NODE_ENV = 'production';
    process.env.PERF_TEST_MODE = 'true';

    expect(shouldSkipRateLimits()).toBe(true);
  });

  it('ignores PERF_TEST_MODE values other than "true"', () => {
    process.env.NODE_ENV = 'production';
    process.env.PERF_TEST_MODE = '1';

    expect(shouldSkipRateLimits()).toBe(false);
  });
});
