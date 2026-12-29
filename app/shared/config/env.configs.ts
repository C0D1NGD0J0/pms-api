import dotenv from 'dotenv';
dotenv.config();

import type {
  AuthCookieConfig,
  AnthropicConfig,
  BullBoardConfig,
  BoldsignConfig,
  DatabaseConfig,
  FeaturesConfig,
  FrontendConfig,
  GeocoderConfig,
  WebAuthnConfig,
  PaystackConfig,
  CaptchaConfig,
  ClamavConfig,
  ServerConfig,
  StripeConfig,
  TwilioConfig,
  EmailConfig,
  RedisConfig,
  VapidConfig,
  AwsConfig,
  JwtConfig,
} from './env.types';

class EnvVariables {
  public EMAIL: EmailConfig;
  public VAPID: VapidConfig;
  public JWT: JwtConfig;
  public BULL_BOARD: BullBoardConfig;
  public AWS: AwsConfig;
  public REDIS: RedisConfig;
  public DATABASE: DatabaseConfig;
  public SERVER: ServerConfig;
  public CLAMAV: ClamavConfig;
  public AUTH_COOKIE: AuthCookieConfig;
  public FRONTEND: FrontendConfig;
  public CAPTCHA: CaptchaConfig;
  public GEOCODER: GeocoderConfig;
  public STRIPE: StripeConfig;
  public PAYSTACK: PaystackConfig;
  public BOLDSIGN: BoldsignConfig;
  public ANTHROPIC: AnthropicConfig;
  public TWILIO: TwilioConfig;
  public FEATURES: FeaturesConfig;
  public WEBAUTHN: WebAuthnConfig;
  public APP_NAME: string;

  constructor() {
    this.APP_NAME = process.env.APP_NAME || '';
    this.SERVER = {
      PORT: Number(process.env.PORT),
      ENV: process.env.NODE_ENV || 'dev',
      LOG_LEVEL: process.env.LOG_LEVEL || 'info',
      ENABLE_CONSOLE_LOGS: process.env.ENABLE_CONSOLE_LOGS === 'true',
      PROCESS_TYPE: (process.env.PROCESS_TYPE as 'api' | 'worker') || 'api',
      CRON_ENABLED: process.env.CRON_ENABLED === 'true',
      ERROR_LOG_ARCHIVE_ENABLED: process.env.ERROR_LOG_ARCHIVE_ENABLED === 'true',
      ERROR_LOG_ARCHIVE_FLUSH_MS:
        Number(process.env.ERROR_LOG_ARCHIVE_FLUSH_MS) || 4 * 60 * 60 * 1000,
      SENTRY_JOB_FAILURE_THROTTLE_MS:
        Number(process.env.SENTRY_JOB_FAILURE_THROTTLE_MS) || 24 * 60 * 60 * 1000,
      DLQ_RETENTION_DAYS: Number(process.env.DLQ_RETENTION_DAYS ?? 30),
      CLAMDSCAN_SOCKET: process.env.CLAMDSCAN_SOCKET || '/tmp/clamd.sock',
    };
    this.AUTH_COOKIE = {
      NAME: process.env.AUTH_COOKIE_NAME || '',
    };
    this.BULL_BOARD = {
      BASE_PATH: process.env.BULL_BOARD_BASE_PATH || '',
    };
    this.REDIS = {
      PORT: Number(process.env.REDIS_PORT) || 6379,
      HOST: process.env.REDIS_HOST || '',
      URL:
        process.env.REDIS_URL ||
        process.env.REDIS_PRIVATE_URL ||
        process.env.REDIS_PUBLIC_URL ||
        '',
      PASSWORD: process.env.REDIS_PASSWORD || '',
      USERNAME: process.env.REDIS_USERNAME || '',
    };
    this.AWS = {
      REGION: process.env.AWS_REGION || '',
      ACCESS_KEY: process.env.AWS_ACCESS_KEY || '',
      SECRET_KEY: process.env.AWS_SECRET_KEY || '',
      BUCKET_NAME: process.env.AWS_BUCKET_NAME || '',
    };
    const useDemoDb = process.env.USE_DEMO_DB === 'true';
    const usePerfDb = process.env.USE_PERF_DB === 'true';
    this.DATABASE = {
      PROD_URL:
        process.env.PROD_DB_URL ||
        process.env.DATABASE_URL ||
        process.env.DATABASE_PRIVATE_URL ||
        '',
      TEST_URL: process.env.TEST_DB_URL || '',
      // `npm run dev:demo` (USE_DEMO_DB=true) runs the dev servers on the demo database, and
      // `npm run dev:perf` (USE_PERF_DB=true) on the load-test database
      DEV_URL:
        (useDemoDb && process.env.DEMO_DB_URL) ||
        (usePerfDb && process.env.PERF_DB_URL) ||
        process.env.DEV_DB_URL ||
        process.env.DATABASE_URL ||
        '',
    };
    if (useDemoDb && !process.env.DEMO_DB_URL) {
      throw new Error(
        'USE_DEMO_DB=true needs DEMO_DB_URL, so the dev database is never used by mistake.'
      );
    }
    if (usePerfDb && !process.env.PERF_DB_URL) {
      throw new Error(
        'USE_PERF_DB=true needs PERF_DB_URL, so the dev database is never used by mistake.'
      );
    }
    if (!process.env.JWT_SECRET) {
      throw new Error('FATAL: JWT_SECRET environment variable is required but not set.');
    }
    if (!process.env.JWT_REFRESH_SECRET) {
      throw new Error('FATAL: JWT_REFRESH_SECRET environment variable is required but not set.');
    }
    this.JWT = {
      EXPIREIN: process.env.JWT_EXPIREIN || '15m',
      SECRET: process.env.JWT_SECRET,
      REFRESH: {
        EXPIRESIN: process.env.JWT_REFRESH_EXPIRESIN || '7d',
        SECRET: process.env.JWT_REFRESH_SECRET,
      },
      EXTENDED_ACCESS_TOKEN_EXPIRY: process.env.JWT_EXTENDED_EXPIRY || '',
      EXTENDED_REFRESH_TOKEN_EXPIRY: process.env.JWT_EXTENDED_REFRESH_TOKEN_EXPIRY || '',
    };
    this.EMAIL = {
      DEV: {
        PROVIDER: process.env.EMAIL_PROVIDER_DEV || '',
        PROVIDER_PORT: Number(process.env.EMAIL_PROVIDER_PORT_DEV),
        PROVIDER_HOST: process.env.EMAIL_PROVIDER_HOST_DEV || '',
        PROVIDER_USERNAME: process.env.EMAIL_PROVIDER_USERNAME_DEV || '',
        PROVIDER_PASSWORD: process.env.EMAIL_PROVIDER_PASSWORD_DEV || '',
      },
      PROD: {
        PROVIDER: process.env.EMAIL_PROVIDER_PROD || '',
        PROVIDER_HOST: process.env.EMAIL_PROVIDER_HOST_PROD || '',
        PROVIDER_PORT: Number(process.env.EMAIL_PROVIDER_PORT_PROD),
        PROVIDER_USERNAME: process.env.EMAIL_PROVIDER_USERNAME_PROD || '',
        PROVIDER_PASSWORD: process.env.EMAIL_PROVIDER_PASSWORD_PROD || '',
      },
      APP_EMAIL_ADDRESS: process.env.APP_EMAIL_ADDRESS || '',
      // Providers reject bursts (Mailtrap's sandbox allows about 1/s; SES starts at 14/s)
      MAX_PER_SECOND:
        Number(process.env.EMAIL_MAX_PER_SECOND) ||
        (process.env.NODE_ENV === 'production' ? 10 : 1),
    };
    this.FRONTEND = {
      URL: (process.env.FRONTEND_URL || '').split(',')[0].trim(),
    };
    this.CAPTCHA = {
      TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY || '',
    };
    this.STRIPE = {
      SECRET_KEY: process.env.STRIPE_SECRET_KEY || '',
      PUBLIC_KEY: process.env.STRIPE_PUBLIC_KEY || '',
      REDIRECT_URL: process.env.STRIPE_REDIRECT_URL || '',
      WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET || '',
      CONNECT_WEBHOOK_SECRET: process.env.STRIPE_CONNECT_WEBHOOK_SECRET || '',
      // Default: $3,000 USD (in cents). Conservative limit that covers both USD and CAD.
      // Override via STRIPE_ACSS_PER_TXN_LIMIT if your Stripe account has a higher limit.
      ACSS_PER_TXN_LIMIT: Number(process.env.STRIPE_ACSS_PER_TXN_LIMIT) || 300_000,
      // Payments Canada Rule H1: days between the PAD pre-debit notice and the bank debit.
      PAD_PRE_NOTIFICATION_DAYS: Number(process.env.PAD_PRE_NOTIFICATION_DAYS) || 10,
    };
    this.PAYSTACK = {
      SECRET_KEY: process.env.PAYSTACK_SECRET_KEY || '',
      BASE_URL: process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co',
    };
    this.BOLDSIGN = {
      API_KEY: process.env.BOLDSIGN_API_KEY || '',
      API_URL: process.env.BOLDSIGN_API_URL || 'https://api.boldsign.com/v1',
      WEBHOOK_SECRET: process.env.BOLDSIGN_WEBHOOK_SECRET || '',
      DEFAULT_SENDER_NAME:
        process.env.BOLDSIGN_DEFAULT_SENDER_NAME || this.APP_NAME || 'PropertyDesk',
      DEFAULT_SENDER_EMAIL:
        process.env.BOLDSIGN_DEFAULT_SENDER_EMAIL ||
        process.env.APP_EMAIL_ADDRESS ||
        'noreply@propertydesk.live',
    };
    this.GEOCODER = {
      PROVIDER: process.env.GEOCODER_PROVIDER || '',
      PROVIDER_KEY: process.env.GEOCODER_PROVIDER_KEY || '',
    };
    this.CLAMAV = {
      ENABLED: process.env.ENABLE_CLAMAV === 'true',
      HOST: process.env.CLAMAV_HOST || 'localhost',
      PORT: Number(process.env.CLAMAV_PORT) || 3310,
      SOCKET: process.env.CLAMDSCAN_SOCKET || '/tmp/clamd.sock',
    };
    this.ANTHROPIC = {
      API_KEY: process.env.ANTHROPIC_API_KEY || '',
      MODEL: process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001',
      MAX_TOKENS: Number(process.env.ANTHROPIC_MAX_TOKENS) || 256,
    };
    this.TWILIO = {
      ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID || '',
      AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN || '',
      VERIFY_SERVICE_SID: process.env.TWILIO_VERIFY_SERVICE_SID || '',
      MESSAGING_SERVICE_SID: process.env.TWILIO_MESSAGING_SERVICE_SID || '',
    };
    this.VAPID = {
      PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY || '',
      PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY || '',
      SUBJECT: process.env.VAPID_SUBJECT || 'mailto:support@propertydesk.live',
    };
    // Every feature switch is opt-in: off unless its FEATURE_* variable is exactly "true".
    // Production must set the ones it uses (see .env.example).
    this.FEATURES = {
      AI_ENABLED: process.env.FEATURE_AI_ENABLED === 'true',
      AI_COMMUNICATION_DRAFT_ENABLED: process.env.FEATURE_AI_COMMUNICATION_DRAFT_ENABLED === 'true',
      AI_MAINTENANCE_TRIAGE_ENABLED: process.env.FEATURE_AI_MAINTENANCE_TRIAGE_ENABLED === 'true',
      // Vision AI sends raw binary (PDF/image) content to Anthropic; review data-handling first
      AI_INVOICE_SCANNING_ENABLED: process.env.FEATURE_AI_INVOICE_SCANNING_ENABLED === 'true',
      // Inspection photo analysis via Claude vision (sends images to Anthropic)
      AI_INSPECTION_ANALYSIS_ENABLED: process.env.FEATURE_AI_INSPECTION_ANALYSIS_ENABLED === 'true',
      AI_REPORT_ANALYSIS_ENABLED: process.env.FEATURE_AI_REPORT_ANALYSIS_ENABLED === 'true',
      ESIGNATURE_ENABLED: process.env.FEATURE_ESIGNATURE_ENABLED === 'true',
      SMS_ENABLED: process.env.FEATURE_SMS_ENABLED === 'true',
      PUSH_NOTIFICATIONS_ENABLED: process.env.FEATURE_PUSH_NOTIFICATIONS_ENABLED === 'true',
      INSPECTION_ENABLED: process.env.FEATURE_INSPECTION_ENABLED === 'true',
      INVOICE_WEBHOOK_ENABLED: process.env.FEATURE_INVOICE_WEBHOOK_ENABLED === 'true',
      // Paystack for Nigerian accounts, until the integration is live
      PAYSTACK_ENABLED: process.env.FEATURE_PAYSTACK_ENABLED === 'true',
      FACILITY_WALLET_ENABLED: process.env.FEATURE_FACILITY_WALLET_ENABLED === 'true',
      // Meter photo reading via Claude vision (sends images to Anthropic)
      AI_METER_READING_ENABLED: process.env.FEATURE_AI_METER_READING_ENABLED === 'true',
    };
    this.WEBAUTHN = {
      ENABLED: process.env.WEBAUTHN_ENABLED === 'true',
      RP_ID: process.env.WEBAUTHN_RP_ID || 'localhost',
      RP_NAME: process.env.WEBAUTHN_RP_NAME || this.APP_NAME || 'PropertyDesk',
      RP_ORIGIN: process.env.WEBAUTHN_RP_ORIGIN || this.FRONTEND.URL || 'http://localhost:3000',
    };
    try {
      this.validateSecretValue();
    } catch (error) {
      console.error('❌ Environment validation failed:', error.message);
      throw error;
    }
  }

  private validateSecretValue(): void {
    // Only validate critical variables in production
    if (this.SERVER.ENV === 'production') {
      const missingVars: string[] = [];

      if (!this.SERVER.PORT || isNaN(this.SERVER.PORT)) {
        missingVars.push('SERVER.PORT (PORT)');
      }

      if (!this.DATABASE.PROD_URL) {
        missingVars.push('DATABASE.PROD_URL (DATABASE_URL or PROD_DB_URL)');
      }

      if (!this.REDIS.URL) {
        missingVars.push('REDIS.URL (REDIS_URL, REDIS_PRIVATE_URL, or REDIS_PUBLIC_URL)');
      }

      missingVars.push(...this.getUnsetFeatureFlags(), ...this.getMissingFeatureSecrets());

      if (missingVars.length > 0) {
        const errorMsg = `Critical environment variables missing or invalid: ${missingVars.join(', ')}`;
        console.error('❌ Environment validation failed:', errorMsg);
        throw new Error(errorMsg);
      }
    } else if (this.SERVER.ENV !== 'test') {
      // In development, warn about missing variables (skip in test to reduce noise)
      const validateObject = (obj: any, parentKey: string = '') => {
        for (const [key, value] of Object.entries(obj)) {
          const fullKey = parentKey ? `${parentKey}.${key}` : key;
          if (typeof value === 'object' && value !== null) {
            validateObject(value, fullKey);
          } else if (
            value === undefined ||
            value === '' ||
            (typeof value === 'number' && isNaN(value))
          ) {
            console.warn(`⚠️ Environment variable ${fullKey} is not set or invalid!`);
          }
        }
      };

      validateObject(this);
    }
  }

  /** A blank or misspelled flag would silently turn its feature off, so each must be true or false. */
  private getUnsetFeatureFlags(): string[] {
    return Object.keys(this.FEATURES)
      .map((flag) => `FEATURE_${flag}`)
      .filter((name) => !['false', 'true'].includes(process.env[name] ?? ''))
      .map((name) => `${name} (must be "true" or "false")`);
  }

  private getMissingFeatureSecrets(): string[] {
    const requiredSecrets = [
      { requiredBy: 'signup bot protection', isEnabled: true, names: ['TURNSTILE_SECRET_KEY'] },
      {
        requiredBy: 'FEATURE_AI_ENABLED',
        isEnabled: this.FEATURES.AI_ENABLED,
        names: ['ANTHROPIC_API_KEY'],
      },
      {
        requiredBy: 'FEATURE_ESIGNATURE_ENABLED',
        isEnabled: this.FEATURES.ESIGNATURE_ENABLED,
        names: ['BOLDSIGN_API_KEY', 'BOLDSIGN_WEBHOOK_SECRET', 'BOLDSIGN_DEFAULT_SENDER_EMAIL'],
      },
      {
        requiredBy: 'FEATURE_SMS_ENABLED',
        isEnabled: this.FEATURES.SMS_ENABLED,
        names: [
          'TWILIO_ACCOUNT_SID',
          'TWILIO_AUTH_TOKEN',
          'TWILIO_VERIFY_SERVICE_SID',
          'TWILIO_MESSAGING_SERVICE_SID',
          'API_BASE_URL',
        ],
      },
      {
        requiredBy: 'FEATURE_PUSH_NOTIFICATIONS_ENABLED',
        isEnabled: this.FEATURES.PUSH_NOTIFICATIONS_ENABLED,
        names: ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'],
      },
      {
        requiredBy: 'FEATURE_PAYSTACK_ENABLED',
        isEnabled: this.FEATURES.PAYSTACK_ENABLED,
        names: ['PAYSTACK_SECRET_KEY'],
      },
    ];

    return requiredSecrets
      .filter(({ isEnabled }) => isEnabled)
      .flatMap(({ requiredBy, names }) =>
        names
          .filter((name) => !process.env[name]?.trim())
          .map((name) => `${name} (required by ${requiredBy})`)
      );
  }
}

export const envVariables: EnvVariables = new EnvVariables();
