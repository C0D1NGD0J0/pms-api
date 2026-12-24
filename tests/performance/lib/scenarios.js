/**
 * Shared scenario and threshold setup for load.js and stress.js. Each user type runs its
 * journey (lib/journeys.js) in its own scenario. How many users, and how they split between
 * types, comes from the command line (run.sh turns these into PERF_* variables):
 *
 *   --situation=rentDay       a ready-made mix (SITUATIONS below)
 *   --mix=tenant=70,admin=30  your own mix, in any proportions
 *   --vus=50                  users at the peak (default: 20 for load, 100 for stress)
 *   --duration=5m             how long load holds the peak (default 60s)
 *   --logins=5                standalone logins per second (default 2)
 */

/**
 * Situations: how users split between types, in percent. Add one here to make it available
 * as --situation=<name>. A type at 0 (or left out) doesn't run.
 */
export const SITUATIONS = {
  /** A normal busy day */
  normal: { admin: 25, finance: 15, operations: 15, tenant: 40, unitOwner: 5 },
  /** Around the 1st: tenants checking and paying rent, owners watching payments come in */
  rentDay: { tenant: 65, finance: 20, admin: 10, unitOwner: 5 },
  /** End of month: owners and accountants on payments, expenses, the P&L and reports */
  monthEnd: { finance: 45, admin: 35, operations: 10, tenant: 10 },
  /** A wave of repairs: tenants reporting, managers triaging service requests and vendors */
  maintenanceSurge: { operations: 45, tenant: 40, admin: 15 },
  /** Only owners and managers in the dashboard: the heaviest aggregations */
  dashboards: { admin: 70, finance: 30 },
  /** Only tenants: the tenant portal on its own */
  tenantsOnly: { tenant: 100 },
  /**
   * Launch day or the 9 a.m. rush: a third of users are signing in (full login flow, bcrypt
   * on every one) while the rest use the app. Shows whether a login rush slows everyone else.
   * spike.js uses it by default.
   */
  launch: { auth: 35, tenant: 30, admin: 20, finance: 5, operations: 10 },
};

const JOURNEYS = {
  auth: 'authJourney',
  admin: 'adminJourney',
  finance: 'financeJourney',
  operations: 'operationsJourney',
  tenant: 'tenantJourney',
  unitOwner: 'unitOwnerJourney',
};

/** Users at the peak: --vus, else the test's default. */
export const peakUsers = (defaultPeak) => Number(__ENV.PERF_VUS) || defaultPeak;

/** How long load.js holds the peak: --duration, else 60s. */
export const holdDuration = () => __ENV.PERF_DURATION || '60s';

/** One line for the run's start: what is being tested, and how. */
export function describeRun(peak, defaultSituation = 'normal') {
  const mix = Object.entries(chosenMix(defaultSituation))
    .filter(([, share]) => share > 0)
    .map(([type, share]) => `${type} ${Math.round(share * 100)}%`)
    .join(', ');
  const name = __ENV.PERF_MIX ? 'custom mix' : __ENV.PERF_SITUATION || defaultSituation;
  return `${name}: ${peak} users at peak (${mix}), ${loginRate()} logins/s`;
}

/** The mix to run, as fractions that add up to 1: --mix, else --situation, else the test's default. */
function chosenMix(defaultSituation = 'normal') {
  let percents;
  if (__ENV.PERF_MIX) {
    percents = Object.fromEntries(
      __ENV.PERF_MIX.split(',').map((pair) => {
        const [type, value] = pair.split('=');
        return [type.trim(), Number(value)];
      })
    );
  } else {
    const name = __ENV.PERF_SITUATION || defaultSituation;
    percents = SITUATIONS[name];
    if (!percents) {
      throw new Error(
        `Unknown --situation=${name}. Choose from: ${Object.keys(SITUATIONS).join(', ')}`
      );
    }
  }
  const unknown = Object.keys(percents).filter((type) => !JOURNEYS[type]);
  if (unknown.length) {
    throw new Error(
      `Unknown user type in the mix: ${unknown.join(', ')}. Use ${Object.keys(JOURNEYS).join(', ')}`
    );
  }
  const total = Object.values(percents).reduce((sum, value) => sum + (value || 0), 0);
  if (!total) throw new Error('The mix has no users: give at least one type a share above 0');
  return Object.fromEntries(
    Object.entries(percents).map(([type, value]) => [type, (value || 0) / total])
  );
}

const loginRate = () => Number(__ENV.PERF_LOGINS) || 2;

/** One ramping-vus scenario per user type in the mix, all following the same stages. */
export function journeyScenarios(stages, { defaultSituation = 'normal' } = {}) {
  const scenarios = {};
  for (const [type, share] of Object.entries(chosenMix(defaultSituation))) {
    if (share <= 0) continue;
    scenarios[type] = {
      executor: 'ramping-vus',
      exec: JOURNEYS[type],
      startVUs: 0,
      stages: stages.map((stage) => ({
        duration: stage.duration,
        // Every type in the mix keeps at least one user while the stage has any
        target: stage.target === 0 ? 0 : Math.max(1, Math.round(stage.target * share)),
      })),
      gracefulRampDown: '10s',
    };
  }
  // Full sign-ins at a steady rate on top of the mix (--logins), and the public baseline
  scenarios.login = {
    executor: 'constant-arrival-rate',
    exec: 'authJourney',
    rate: loginRate(),
    timeUnit: '1s',
    duration: totalDuration(stages),
    preAllocatedVUs: Math.max(5, loginRate() * 3),
  };
  scenarios.public = {
    executor: 'constant-vus',
    exec: 'publicJourney',
    vus: 1,
    duration: totalDuration(stages),
  };
  return scenarios;
}

function parseDuration(duration) {
  const match = /^(\d+)(s|m|h)$/.exec(duration);
  if (!match) throw new Error(`Use durations like 30s, 2m or 1h: ${duration}`);
  const secondsPerUnit = { s: 1, m: 60, h: 3600 };
  return Number(match[1]) * secondsPerUnit[match[2]];
}

function totalDuration(stages) {
  const seconds = stages.reduce((sum, stage) => sum + parseDuration(stage.duration), 0);
  return `${seconds}s`;
}

/** p95 targets per endpoint tag, in milliseconds */
export const P95_TARGETS = {
  login_email: 300, // the email step: one user lookup
  login: 800, // the password step: bcrypt + DB + Redis writes
  login_me: 300,
  refresh: 300,
  logout: 300,
  signup_countries: 300,
  signup: 1500, // one transaction: user, account, profile, subscription; queues an email
  me: 300,
  dashboard: 500, // multi-collection aggregation
  payment_stats: 500,
  lease_stats: 500,
  properties: 300,
  users: 300,
  tenants: 300,
  leases: 300,
  payments: 300,
  expenses: 300,
  expense_summary: 500, // P&L aggregation
  reports: 300,
  facility_summary: 500,
  maintenance: 300,
  maintenance_stats: 500,
  inspections: 300,
  vendors: 300,
  guest_pass_stats: 500,
  tenant_me: 300,
  tenant_payments: 300,
  tenant_maintenance: 300,
  unit_owner: 300,
  sub_plans: 100, // public, cached
};

/** Thresholds for every tag; `slack` multiplies the targets (stress uses a looser one). */
export function thresholds({ slack = 1, errorRate = 0.01, checkRate = 0.95 } = {}) {
  const result = { http_req_failed: [`rate<${errorRate}`], checks: [`rate>${checkRate}`] };
  for (const [tag, p95] of Object.entries(P95_TARGETS)) {
    result[`http_req_duration{name:${tag}}`] = [`p(95)<${p95 * slack}`];
  }
  return result;
}
