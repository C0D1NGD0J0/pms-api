/** Production refuses to start when a feature flag is blank or an enabled feature has no keys. */
describe('production environment checks', () => {
  const original = { ...process.env };
  const flags = [
    'FEATURE_AI_ENABLED',
    'FEATURE_AI_COMMUNICATION_DRAFT_ENABLED',
    'FEATURE_AI_MAINTENANCE_TRIAGE_ENABLED',
    'FEATURE_AI_INVOICE_SCANNING_ENABLED',
    'FEATURE_AI_INSPECTION_ANALYSIS_ENABLED',
    'FEATURE_AI_REPORT_ANALYSIS_ENABLED',
    'FEATURE_AI_METER_READING_ENABLED',
    'FEATURE_ESIGNATURE_ENABLED',
    'FEATURE_SMS_ENABLED',
    'FEATURE_PUSH_NOTIFICATIONS_ENABLED',
    'FEATURE_INSPECTION_ENABLED',
    'FEATURE_INVOICE_WEBHOOK_ENABLED',
    'FEATURE_PAYSTACK_ENABLED',
    'FEATURE_FACILITY_WALLET_ENABLED',
  ];

  const loadConfig = () =>
    jest.isolateModulesAsync(async () => {
      await import('@shared/config/env.configs');
    });

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(process.env, {
      NODE_ENV: 'production',
      PORT: '5000',
      JWT_SECRET: 'test-secret',
      JWT_REFRESH_SECRET: 'test-refresh-secret',
      PROD_DB_URL: 'mongodb://localhost:27017/pms',
      REDIS_URL: 'redis://localhost:6379',
      TURNSTILE_SECRET_KEY: 'turnstile',
    });
    flags.forEach((flag) => (process.env[flag] = 'false'));
  });

  afterEach(() => {
    process.env = { ...original };
    jest.restoreAllMocks();
  });

  it('starts when every flag is set and disabled features have no keys', async () => {
    process.env.BOLDSIGN_API_KEY = '';
    process.env.PAYSTACK_SECRET_KEY = '';
    await expect(loadConfig()).resolves.toBeUndefined();
  });

  it.each(flags)('refuses to start when %s is blank', async (flag) => {
    process.env[flag] = '';
    await expect(loadConfig()).rejects.toThrow(flag);
  });

  it('refuses a flag that is neither true nor false', async () => {
    process.env.FEATURE_SMS_ENABLED = 'yes';
    await expect(loadConfig()).rejects.toThrow('FEATURE_SMS_ENABLED');
  });

  it('refuses to start without the signup bot protection key', async () => {
    process.env.TURNSTILE_SECRET_KEY = '';
    await expect(loadConfig()).rejects.toThrow('TURNSTILE_SECRET_KEY');
  });

  it.each([
    ['FEATURE_AI_ENABLED', 'ANTHROPIC_API_KEY'],
    ['FEATURE_ESIGNATURE_ENABLED', 'BOLDSIGN_API_KEY'],
    ['FEATURE_SMS_ENABLED', 'TWILIO_AUTH_TOKEN'],
    ['FEATURE_PUSH_NOTIFICATIONS_ENABLED', 'VAPID_PUBLIC_KEY'],
    ['FEATURE_PAYSTACK_ENABLED', 'PAYSTACK_SECRET_KEY'],
  ])('refuses to start when %s is on without %s', async (flag, secret) => {
    process.env[flag] = 'true';
    process.env[secret] = '';
    await expect(loadConfig()).rejects.toThrow(secret);
  });

  it('lists every problem at once', async () => {
    process.env.FEATURE_INSPECTION_ENABLED = '';
    process.env.TURNSTILE_SECRET_KEY = '';
    await expect(loadConfig()).rejects.toThrow(/FEATURE_INSPECTION_ENABLED.*TURNSTILE_SECRET_KEY/);
  });
});
