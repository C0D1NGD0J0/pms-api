/** `npm run dev:perf` (USE_PERF_DB=true) points the dev database at PERF_DB_URL. */
describe('load-test database switch', () => {
  const original = { ...process.env };

  const loadDevUrl = async () => {
    let devUrl = '';
    await jest.isolateModulesAsync(async () => {
      const { envVariables } = await import('@shared/config/env.configs');
      devUrl = envVariables.DATABASE.DEV_URL;
    });
    return devUrl;
  };

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-secret';
    process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
    process.env.DEV_DB_URL = 'mongodb://localhost:27017/pms-dev';
    process.env.PERF_DB_URL = 'mongodb://localhost:27017/pms_perf';
    delete process.env.USE_DEMO_DB;
  });

  afterEach(() => {
    process.env = { ...original };
  });

  it('uses the dev database normally', async () => {
    delete process.env.USE_PERF_DB;
    expect(await loadDevUrl()).toBe('mongodb://localhost:27017/pms-dev');
  });

  it('uses the load-test database when USE_PERF_DB=true', async () => {
    process.env.USE_PERF_DB = 'true';
    expect(await loadDevUrl()).toBe('mongodb://localhost:27017/pms_perf');
  });

  it('refuses to start in load-test mode without PERF_DB_URL rather than use the dev database', async () => {
    process.env.USE_PERF_DB = 'true';
    process.env.PERF_DB_URL = '';
    await expect(loadDevUrl()).rejects.toThrow(/PERF_DB_URL/);
  });
});
