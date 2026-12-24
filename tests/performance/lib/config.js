/**
 * Who k6 logs in as and where, from tests/performance/data/<target>.json. The seed writes it:
 * `npm run seed:perf` (local) or `npm run seed:perf:staging`. run.sh passes TARGET, the
 * password (SEED_PASSWORD from .env) and PERF_MARKETS (from --only=uk,ng).
 */
import { SharedArray } from 'k6/data';

const TARGET = __ENV.TARGET || 'local';
// Where each target's API is when there's no data file yet (the signup test doesn't need one)
const API_URLS = {
  local: 'http://localhost:5001',
  staging: 'https://pms-api-staging.up.railway.app',
};
const data = readData();

function readData() {
  try {
    return JSON.parse(open(`../data/${TARGET}.json`));
  } catch {
    return { baseUrl: API_URLS[TARGET], accounts: [], tenants: [] };
  }
}

/** Markets to test: all seeded ones, or just those named with --only=uk,ng */
const onlyMarkets = (__ENV.PERF_MARKETS || '').split(',').filter(Boolean);
const inScope = (account) => !onlyMarkets.length || onlyMarkets.includes(account.market);

export const BASE_URL = __ENV.BASE_URL || data.baseUrl;
export const API = `${BASE_URL}/api/v1`;

// The seed's local default; anywhere else the password must come from SEED_PASSWORD
const isLocal = /localhost|127\.0\.0\.1/.test(BASE_URL);
export const PASSWORD = __ENV.SEED_PASSWORD || (isLocal ? 'Demo@2026!' : '');

/** [{ market, cuid, plan, features, ownerEmail, managerEmail, unitOwnerEmail? }] */
export const ACCOUNTS = new SharedArray('accounts', () => data.accounts.filter(inScope));

/** Accounts with an outside unit owner (service charges) */
export const UNIT_OWNER_ACCOUNTS = new SharedArray('unitOwnerAccounts', () =>
  data.accounts.filter((account) => inScope(account) && account.unitOwnerEmail)
);

function tenantsInScope() {
  const cuids = data.accounts.filter(inScope).map((account) => account.cuid);
  return data.tenants.filter((tenant) => cuids.includes(tenant.cuid));
}

/** The bulk tenants of the markets in scope: [{ email, uid, luid, cuid }] */
export const TENANTS = new SharedArray('tenants', tenantsInScope);

/**
 * The API keeps one refresh token per user, so a second login as the same tenant replaces the
 * first one's (and logging out removes it). Two journeys sharing tenants would log each other
 * out. Tenants are split instead: the sign-in journey gets the odd ones, the portal the even.
 */
export const PORTAL_TENANTS = new SharedArray('portalTenants', () =>
  tenantsInScope().filter((_tenant, index) => index % 2 === 0)
);
export const SIGN_IN_TENANTS = new SharedArray('signInTenants', () =>
  tenantsInScope().filter((_tenant, index) => index % 2 === 1)
);

export function checkConfig() {
  if (!data.accounts.length) {
    const seed = TARGET === 'staging' ? 'seed:perf:staging' : 'seed:perf';
    throw new Error(`No k6 data for ${TARGET} yet: run npm run ${seed} first`);
  }
  if (!PASSWORD) throw new Error(`Add SEED_PASSWORD to .env: ${BASE_URL} is not local`);
  if (!ACCOUNTS.length) throw new Error(`No seeded accounts match --only=${onlyMarkets.join(',')}`);
  if (!TENANTS.length) throw new Error('No bulk tenants: reseed with npm run seed:perf');
  console.log(
    `k6 → ${BASE_URL}: ${ACCOUNTS.map((account) => account.market).join(', ')} (${TENANTS.length} tenants)`
  );
}
