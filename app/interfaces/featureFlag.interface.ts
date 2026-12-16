export enum FeatureFlag {
  AI_COMMUNICATION_DRAFT = 'AI_COMMUNICATION_DRAFT',
  AI_INSPECTION_ANALYSIS = 'AI_INSPECTION_ANALYSIS',
  AI_MAINTENANCE_TRIAGE = 'AI_MAINTENANCE_TRIAGE',
  AI_INVOICE_SCANNING = 'AI_INVOICE_SCANNING',
  AI_REPORT_ANALYSIS = 'AI_REPORT_ANALYSIS',
  PUSH_NOTIFICATIONS = 'PUSH_NOTIFICATIONS',
  // Reads a meter photo with Claude vision to suggest the reading (sends images to Anthropic)
  AI_METER_READING = 'AI_METER_READING',
  // Disabled by default until HMAC webhook signature verification is implemented (e.g. jobberman etc).
  // Set FEATURE_INVOICE_WEBHOOK_ENABLED=true only in environments with network-level protection.
  INVOICE_WEBHOOK = 'INVOICE_WEBHOOK',
  // Prepaid facility/service-charge wallet per lease (diesel, security, water, etc.)
  FACILITY_WALLET = 'FACILITY_WALLET',
  INSPECTION = 'INSPECTION',
  ESIGNATURE = 'ESIGNATURE',
  // Paystack for Nigerian accounts (rent, maintenance charges, payouts). Off by default.
  PAYSTACK = 'PAYSTACK',
  MCP = 'MCP',
  SMS = 'SMS',
}
