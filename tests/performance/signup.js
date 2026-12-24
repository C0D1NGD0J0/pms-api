/**
 * Signup test (opt-in, writes data): new accounts signing up at a steady rate, plus two people
 * signing up with the same email at the same moment. It checks that signup keeps working and
 * stays fast under concurrency, not raw throughput: real signups are tens per hour.
 *
 *   npm run test:perf:signup                         20 signups a minute for a minute, free plan
 *   npm run test:perf:signup -- --rate=60 --duration=3m
 *   npm run test:perf:signup -- --plan=growth        a paid plan: adds a Stripe price lookup each
 *
 * Every signup creates a real account (user, account, profile, subscription) and queues an
 * activation email. So:
 *   · emails are perf.signup.<run>.<n>@example.com; npm run seed:perf:clean deletes the accounts
 *   · staging must send email through a sandbox (Mailtrap), never a real provider
 *   · staging needs PERF_TEST_MODE=true (signup allows 5 an hour per IP) and, while testing,
 *     TURNSTILE_SECRET_KEY set to Cloudflare's always-pass test secret (see the README)
 */
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';

import { PASSWORD, BASE_URL, API } from './lib/config.js';

const SIGNUPS_PER_MINUTE = Number(__ENV.PERF_SIGNUP_RATE) || 20;
const DURATION = __ENV.PERF_DURATION || '1m';
const PLAN = __ENV.PERF_PLAN || 'essential';
// Unique per run, so emails never clash with an earlier run's accounts
const RUN = __ENV.PERF_RUN_ID || String(Date.now());
// Cloudflare Turnstile's documented test token; passes with its always-pass test secret
const CAPTCHA_TEST_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

export const options = {
  scenarios: {
    signups: {
      executor: 'constant-arrival-rate',
      exec: 'signupJourney',
      rate: SIGNUPS_PER_MINUTE,
      timeUnit: '1m',
      duration: DURATION,
      preAllocatedVUs: Math.max(5, Math.ceil(SIGNUPS_PER_MINUTE / 10)),
    },
    sameEmail: {
      executor: 'per-vu-iterations',
      exec: 'sameEmailJourney',
      vus: 1,
      iterations: 1,
      startTime: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'http_req_duration{name:signup}': ['p(95)<1500'],
    'http_req_duration{name:signup_countries}': ['p(95)<300'],
  },
};

/** The plan's price, read the way the signup page reads it. */
export function setup() {
  if (!PASSWORD) throw new Error(`Add SEED_PASSWORD to .env: ${BASE_URL} is not local`);
  console.log(
    `signup → ${BASE_URL}: ${SIGNUPS_PER_MINUTE}/min for ${DURATION}, ${PLAN} plan, run ${RUN}`
  );
  const response = http.get(`${API}/subscriptions/plans`);
  const body = response.json();
  const plans = Array.isArray(body) ? body : body.data;
  const plan = (plans || []).find((candidate) => candidate.planName === PLAN);
  if (!plan) throw new Error(`No ${PLAN} plan in /subscriptions/plans (status ${response.status})`);
  // k6 passes setup data on as JSON, where a missing value becomes null: use '' for "none"
  return {
    planId: plan.pricing.monthly.priceId || 'essential',
    lookUpKey: plan.pricing.monthly.lookUpKey || '',
  };
}

function signupBody(plan, number) {
  const email = `perf.signup.${RUN}.${number}@example.com`;
  return {
    email,
    firstName: 'Perf',
    lastName: `Signup${number}`,
    displayName: `Perf Signup ${number}`,
    password: PASSWORD,
    cpassword: PASSWORD,
    location: 'Toronto, Canada',
    termsAccepted: true,
    lang: 'en',
    timeZone: 'America/Toronto',
    accountType: {
      planId: plan.planId,
      // The API accepts a string or no field at all, not null
      ...(plan.lookUpKey && { lookUpKey: plan.lookUpKey }),
      planName: PLAN,
      category: 'individual',
      billingInterval: 'monthly',
    },
  };
}

const signupParams = (extra = {}) => ({
  headers: { 'Content-Type': 'application/json', 'x-captcha-token': CAPTCHA_TEST_TOKEN },
  tags: { name: 'signup' },
  ...extra,
});

/** One new person: the page loads the country list, then they submit the form. */
export function signupJourney(plan) {
  const countries = http.get(`${API}/auth/signup_countries`, {
    tags: { name: 'signup_countries' },
  });
  check(countries, { 'signup_countries: 200': (r) => r.status === 200 });
  sleep(2); // filling in the form

  const response = http.post(
    `${API}/auth/signup`,
    JSON.stringify(signupBody(plan, exec.scenario.iterationInTest)),
    signupParams()
  );
  // Show why a signup was turned away (validation message, captcha, rate limit)
  if (response.status !== 200)
    console.warn(`signup ${response.status}: ${String(response.body).slice(0, 300)}`);
  check(response, {
    'signup: 200': (r) => r.status === 200,
    'signup: success': (r) => r.status === 200 && r.json('success') === true,
  });
}

/** Two people submit the same email at the same moment: exactly one account, and no 500. */
export function sameEmailJourney(plan) {
  const body = JSON.stringify(signupBody(plan, 'same'));
  // A 4xx is the right answer for the second one, so it doesn't count as a failed request
  const params = signupParams({
    responseCallback: http.expectedStatuses(200, 400, 409, 422),
    tags: { name: 'signup_same_email' },
  });
  const [first, second] = http.batch([
    ['POST', `${API}/auth/signup`, body, params],
    ['POST', `${API}/auth/signup`, body, params],
  ]);
  const statuses = [first.status, second.status];
  check(statuses, {
    'same email: exactly one account created': (s) =>
      s.filter((status) => status === 200).length === 1,
    'same email: no server error': (s) => s.every((status) => status < 500),
  });
}
