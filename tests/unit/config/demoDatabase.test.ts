/** `npm run dev:demo` (USE_DEMO_DB=true) points the dev database at DEMO_DB_URL. */
describe('demo database switch', () => {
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
    process.env.DEMO_DB_URL = 'mongodb://localhost:27017/pms_demo';
  });

  afterEach(() => {
    process.env = { ...original };
  });

  it('uses the dev database normally', async () => {
    delete process.env.USE_DEMO_DB;
    expect(await loadDevUrl()).toBe('mongodb://localhost:27017/pms-dev');
  });

  it('uses the demo database when USE_DEMO_DB=true', async () => {
    process.env.USE_DEMO_DB = 'true';
    expect(await loadDevUrl()).toBe('mongodb://localhost:27017/pms_demo');
  });

  it('refuses to start in demo mode without DEMO_DB_URL rather than use the dev database', async () => {
    process.env.USE_DEMO_DB = 'true';
    process.env.DEMO_DB_URL = '';
    await expect(loadDevUrl()).rejects.toThrow(/DEMO_DB_URL/);
  });
});
