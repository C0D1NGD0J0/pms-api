/**
 * Smoke test: every journey once per seeded account, so every market and plan is checked.
 * Run it before load or stress; if anything fails here, something is broken, not slow.
 *
 *   npm run test:perf:smoke            (npm run test:perf:smoke:staging on staging)
 */
import { UNIT_OWNER_ACCOUNTS, checkConfig, ACCOUNTS } from './lib/config.js';

export * from './lib/journeys.js';

// One VU per account: each VU takes a different one (see pickForVu in lib/journeys.js).
// ACCOUNTS is a SharedArray, already loaded in k6's init stage when this runs.
const perAccount = (exec, count = ACCOUNTS.length) => ({
  executor: 'per-vu-iterations',
  exec,
  vus: Math.max(1, count),
  iterations: 1,
});

export const options = {
  scenarios: {
    admin: perAccount('adminJourney'),
    finance: perAccount('financeJourney'),
    operations: perAccount('operationsJourney'),
    tenant: perAccount('tenantJourney'),
    unitOwner: perAccount('unitOwnerJourney', UNIT_OWNER_ACCOUNTS.length),
    public: perAccount('publicJourney', 1),
  },
  // Every request must succeed; no timing targets on a single pass
  thresholds: { http_req_failed: ['rate==0'], checks: ['rate==1'] },
};

export function setup() {
  checkConfig();
}
