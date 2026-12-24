/**
 * What each kind of user does: the read-heavy pages they open most. Every request is tagged
 * by name, so results and thresholds are per endpoint.
 *
 * VUs are spread over every seeded market (ca, us, uk, ng…), so each run covers every region,
 * currency and plan. An endpoint is skipped for accounts whose plan doesn't include it
 * (a Growth account has no expenses), the same way the UI hides it.
 *
 * Left out on purpose: writes (they send emails and queue jobs), uploads (S3), payout and bank
 * routes (they call Stripe / Paystack), SSE streams and webhooks.
 */
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';

import { forgetSession, session, login } from './auth.js';
import { UNIT_OWNER_ACCOUNTS, SIGN_IN_TENANTS, PORTAL_TENANTS, ACCOUNTS, API } from './config.js';

function get(path, name) {
  const response = http.get(`${API}${path}`, { tags: { name } });
  check(response, { [`${name}: 200`]: (r) => r.status === 200 });
  sleep(0.3);
  return response;
}

/** Each VU sticks to one item of a list, so VUs spread evenly across it. */
const pickForVu = (list) => list[exec.vu.idInTest % list.length];
const has = (account, feature) => account.features.includes(feature);
const isoDay = (date) => date.toISOString().slice(0, 10);

/**
 * Signing in the way the login page does it, start to finish: email first (the API answers
 * "password required"), then email and password, then the page load's /me, a token refresh,
 * and logging out (so test sessions don't pile up in Redis). bcrypt makes the password step the
 * most expensive request in the API, so this journey has its own rate (--logins) and is the
 * main part of the `launch` situation.
 */
export function authJourney() {
  // Each VU signs in as its own tenant, so two VUs never share one (while sign-in VUs stay
  // below the number of sign-in tenants: half the bulk tenants)
  const tenant = pickForVu(SIGN_IN_TENANTS);
  const json = { headers: { 'Content-Type': 'application/json' } };

  const emailStep = http.post(`${API}/auth/login`, JSON.stringify({ email: tenant.email }), {
    ...json,
    tags: { name: 'login_email' },
  });
  check(emailStep, {
    'login_email: asks for the password': (r) =>
      r.status === 200 && r.json('step') === 'password_required',
  });
  sleep(1); // typing the password

  if (!login(tenant.email, tenant.cuid)) return;
  get(`/auth/${tenant.cuid}/me`, 'login_me');

  const refresh = http.post(`${API}/auth/refresh_token`, null, { tags: { name: 'refresh' } });
  check(refresh, { 'refresh: 200': (r) => r.status === 200 });

  const logout = http.del(`${API}/auth/${tenant.cuid}/logout`, null, { tags: { name: 'logout' } });
  check(logout, { 'logout: 200': (r) => r.status === 200 });
  forgetSession();
}

/** Owner on the dashboard and the main lists. */
export function adminJourney() {
  const account = pickForVu(ACCOUNTS);
  const { cuid } = account;
  if (!session(account.ownerEmail, cuid)) return;
  get(`/auth/${cuid}/me`, 'me');
  get(`/metrics/${cuid}/dashboard`, 'dashboard');
  get(`/payments/${cuid}/stats`, 'payment_stats');
  get(`/leases/${cuid}/stats`, 'lease_stats');
  get(`/properties/${cuid}?pagination[page]=1&pagination[limit]=10`, 'properties');
  get(`/users/${cuid}/users?page=1&limit=10`, 'users');
  get(`/users/${cuid}/filtered-tenants?pagination[page]=1&pagination[limit]=10`, 'tenants');
  get(`/leases/${cuid}?filter[status]=active&pagination[page]=1&pagination[limit]=10`, 'leases');
}

/** Money pages: payments, and on plans that have them expenses, the P&L, reports and service charges. */
export function financeJourney() {
  const account = pickForVu(ACCOUNTS);
  const { cuid } = account;
  if (!session(account.ownerEmail, cuid)) return;
  get(`/payments/${cuid}?page=1&limit=10`, 'payments');
  if (has(account, 'expenseTracking')) {
    const to = new Date();
    const from = new Date(to.getTime() - 365 * 864e5);
    get(`/expenses/${cuid}?page=1&limit=10`, 'expenses');
    get(`/expenses/${cuid}/summary?from=${isoDay(from)}&to=${isoDay(to)}`, 'expense_summary');
  }
  if (has(account, 'reportingAnalytics')) get(`/reports/${cuid}`, 'reports');
  if (has(account, 'facilityWallet')) get(`/facility/${cuid}/summary`, 'facility_summary');
}

/** A manager (or a landlord without staff) on service requests, inspections, vendors and visitors. */
export function operationsJourney() {
  const account = pickForVu(ACCOUNTS);
  const { cuid } = account;
  if (!session(account.managerEmail, cuid)) return;
  if (has(account, 'maintenanceRequestService')) {
    get(`/maintenance_requests/${cuid}?page=1&limit=10`, 'maintenance');
    get(`/maintenance_requests/${cuid}/stats`, 'maintenance_stats');
  }
  if (has(account, 'inspectionService')) get(`/inspections/${cuid}`, 'inspections');
  if (has(account, 'vendorManagement')) get(`/vendors/${cuid}`, 'vendors');
  if (has(account, 'guestPassService')) get(`/guest-passes/${cuid}/stats`, 'guest_pass_stats');
}

/** A bulk tenant in the tenant portal: each VU is a different tenant, across every market. */
export function tenantJourney() {
  const tenant = pickForVu(PORTAL_TENANTS);
  if (!session(tenant.email, tenant.cuid)) return;
  get(`/auth/${tenant.cuid}/me`, 'tenant_me');
  get(`/payments/${tenant.cuid}?tenantUid=${tenant.uid}&page=1&limit=10`, 'tenant_payments');
  get(`/maintenance_requests/${tenant.cuid}?page=1&limit=10`, 'tenant_maintenance');
}

/** An outside unit owner checking their service-charge account (Portfolio markets). */
export function unitOwnerJourney() {
  if (!UNIT_OWNER_ACCOUNTS.length) return;
  const account = pickForVu(UNIT_OWNER_ACCOUNTS);
  if (!session(account.unitOwnerEmail, account.cuid)) return;
  get(`/facility/${account.cuid}/owners/mine`, 'unit_owner');
}

/** The public plans list: no auth, cached, the fastest baseline. */
export function publicJourney() {
  get('/subscriptions/plans', 'sub_plans');
}
