export interface FeaturesConfig {
  AI_COMMUNICATION_DRAFT_ENABLED: boolean;
  AI_INSPECTION_ANALYSIS_ENABLED: boolean;
  AI_MAINTENANCE_TRIAGE_ENABLED: boolean;
  AI_INVOICE_SCANNING_ENABLED: boolean;
  AI_REPORT_ANALYSIS_ENABLED: boolean;
  PUSH_NOTIFICATIONS_ENABLED: boolean;
  AI_METER_READING_ENABLED: boolean;
  INVOICE_WEBHOOK_ENABLED: boolean;
  FACILITY_WALLET_ENABLED: boolean;
  INSPECTION_ENABLED: boolean;
  ESIGNATURE_ENABLED: boolean;
  PAYSTACK_ENABLED: boolean;
  SMS_ENABLED: boolean;
  MCP_ENABLED: boolean;
  AI_ENABLED: boolean;
}

export interface ServerConfig {
  SENTRY_JOB_FAILURE_THROTTLE_MS: number;
  ERROR_LOG_ARCHIVE_FLUSH_MS: number;
  ERROR_LOG_ARCHIVE_ENABLED: boolean;
  PROCESS_TYPE: 'api' | 'worker';
  ENABLE_CONSOLE_LOGS: boolean;
  DLQ_RETENTION_DAYS: number;
  CLAMDSCAN_SOCKET: string;
  CRON_ENABLED: boolean;
  LOG_LEVEL: string;
  PORT: number;
  ENV: string;
}

export interface StripeConfig {
  PAD_PRE_NOTIFICATION_DAYS: number;
  CONNECT_WEBHOOK_SECRET: string;
  ACSS_PER_TXN_LIMIT: number;
  WEBHOOK_SECRET: string;
  REDIRECT_URL: string;
  SECRET_KEY: string;
  PUBLIC_KEY: string;
}

export interface JwtConfig {
  REFRESH: {
    EXPIRESIN: string;
    SECRET: string;
  };
  EXTENDED_REFRESH_TOKEN_EXPIRY: string;
  EXTENDED_ACCESS_TOKEN_EXPIRY: string;
  EXPIREIN: string;
  SECRET: string;
}

export interface EmailProviderConfig {
  PROVIDER_USERNAME: string;
  PROVIDER_PASSWORD: string;
  PROVIDER_PORT: number;
  PROVIDER_HOST: string;
  PROVIDER: string;
}

export interface BoldsignConfig {
  DEFAULT_SENDER_EMAIL: string;
  DEFAULT_SENDER_NAME: string;
  WEBHOOK_SECRET: string;
  API_KEY: string;
  API_URL: string;
}

export interface CaptchaConfig {
  // Cloudflare Turnstile secret; empty turns the check off (local dev, tests)
  TURNSTILE_SECRET_KEY: string;
}

export interface EmailConfig {
  PROD: EmailProviderConfig;
  APP_EMAIL_ADDRESS: string;
  DEV: EmailProviderConfig;
  MAX_PER_SECOND: number;
}

export interface TwilioConfig {
  MESSAGING_SERVICE_SID: string;
  VERIFY_SERVICE_SID: string;
  ACCOUNT_SID: string;
  AUTH_TOKEN: string;
}

export interface RedisConfig {
  USERNAME?: string;
  PASSWORD?: string;
  PORT: number;
  HOST: string;
  URL: string;
}

export interface AwsConfig {
  BUCKET_NAME: string;
  ACCESS_KEY: string;
  SECRET_KEY: string;
  REGION: string;
}

export interface WebAuthnConfig {
  RP_ORIGIN: string;
  ENABLED: boolean;
  RP_NAME: string;
  RP_ID: string;
}

export interface ClamavConfig {
  ENABLED: boolean;
  SOCKET: string;
  HOST: string;
  PORT: number;
}

export interface VapidConfig {
  PRIVATE_KEY: string;
  PUBLIC_KEY: string;
  SUBJECT: string;
}

export interface DatabaseConfig {
  PROD_URL: string;
  TEST_URL: string;
  DEV_URL: string;
}

export interface AnthropicConfig {
  MAX_TOKENS: number;
  API_KEY: string;
  MODEL: string;
}

export interface GeocoderConfig {
  PROVIDER_KEY: string;
  PROVIDER: string;
}

// Paystack (Nigeria): rent, maintenance charges and payouts. Webhooks are signed with the
// secret key, so there is no separate webhook secret.
export interface PaystackConfig {
  SECRET_KEY: string;
  BASE_URL: string;
}

export interface BullBoardConfig {
  BASE_PATH: string;
}

export interface AuthCookieConfig {
  NAME: string;
}

export interface FrontendConfig {
  URL: string;
}
